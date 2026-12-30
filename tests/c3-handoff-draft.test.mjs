/**
 * Batch C / C-3 — manual new-session handoff draft tests.
 *
 * Covers the C2 acceptance checklist:
 *   - <= 4KB UTF-8 brief, deterministic truncation notice, billing wording;
 *   - unverified workspace metadata => local draft only, no createSession;
 *   - double-click / concurrent submit => one handoffId, one createSession;
 *   - seed failure after target creation => resume only seeds, never recreates;
 *   - in-flight jobs keep their source owner unless explicitly reassigned, and
 *     the old session's unsent draft is preserved verbatim;
 *   - target workspace roots equal the source session's multi-root set.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BILLING_NOTICE,
  HANDOFF_STATE,
  MAX_BRIEF_BYTES,
  HandoffDraftManager,
  buildHandoffBrief,
  verifyWorkspaceRoots,
} from '../dsh-plugin/lib/core/handoff-draft.mjs';

const SOURCE_ID = 'src-session-c3';
const HANDOFF_KEY = 'manual-handoff-c3';
const ROOTS = ['E:\\work\\repo-a', 'E:\\work\\repo-b'];

function createTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c3-handoff-draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSource(overrides = {}) {
  return {
    id: SOURCE_ID,
    workspaceRoots: [...ROOTS],
    workspaceMetadata: { complete: true, roots: [...ROOTS] },
    decisions: ['保留手动新会话续接边界'],
    openItems: ['补齐 C2 验收单测'],
    fileAnchors: ['dsh-plugin/lib/core/handoff-draft.mjs:L1-L20'],
    inFlightJobs: [
      {
        jobId: 'job-1',
        title: 'build',
        status: 'running',
        ownerSessionId: 'input-owner-must-not-win',
      },
    ],
    unsentDraft: {
      text: '旧会话中尚未发送的完整草稿',
      revision: 3,
      parts: ['保持原样', '不得清空'],
    },
    ...overrides,
  };
}

function managerInput(source, overrides = {}) {
  return {
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
    sourceSession: source,
    resolver: async () => true,
    ...overrides,
  };
}

test('C2 brief: explicit fields, <=4KB UTF-8, and distinct billing notice', () => {
  const input = {
    sourceSessionId: 'src-brief-1',
    decisions: ['保留手动新会话续接边界', '禁止静默丢弃计费提示'],
    openItems: ['等待主控验收 C2', '补齐断线恢复'],
    fileAnchors: ['dsh-plugin/lib/core/handoff-draft.mjs:L1-L40'],
    inFlightJobRefs: [
      {
        jobId: 'job-brief-1',
        title: 'build-core',
        ownerSessionId: 'input-owner',
      },
    ],
    workspaceRoots: ROOTS,
  };

  const result = buildHandoffBrief(input);

  assert.equal(result.truncated, false);
  assert.equal(result.originalBytes, result.finalBytes);
  assert.equal(result.finalBytes, Buffer.byteLength(result.brief, 'utf8'));
  assert.ok(result.finalBytes <= MAX_BRIEF_BYTES);
  assert.equal(result.maxBytes, MAX_BRIEF_BYTES);
  assert.deepEqual(result.omittedSections, []);
  assert.deepEqual(result.truncatedFields, []);
  assert.equal(result.truncationNotice, null);
  assert.equal(result.billingNotice, BILLING_NOTICE);

  assert.ok(result.brief.includes('src-brief-1'));
  assert.ok(result.brief.includes('保留手动新会话续接边界'));
  assert.ok(result.brief.includes('等待主控验收 C2'));
  assert.ok(result.brief.includes('handoff-draft.mjs:L1-L40'));
  assert.ok(result.brief.includes('job-brief-1'));
  assert.ok(result.brief.includes('"ownerSessionId":"src-brief-1"'));
  assert.ok(result.brief.includes('"readOnly":true'));
  assert.ok(result.brief.includes('repo-a'));
  assert.ok(result.brief.includes('repo-b'));
  assert.ok(result.brief.includes(BILLING_NOTICE));

  assert.match(result.billingNotice, /本地零费用整理草稿/);
  assert.match(result.billingNotice, /向新会话发送首条消息将开始模型计费/);
  assert.match(result.billingNotice, /仅传引用不等于自动获得旧会话读取权/);
});

test('C2 brief: oversized input truncates deterministically with explicit notice', () => {
  const input = {
    sourceSessionId: 'src-long-brief',
    decisions: Array.from(
      { length: 40 },
      (_, index) => `决策 ${index}：${'保留关键决策与验收上下文。'.repeat(8)}`,
    ),
    openItems: Array.from({ length: 10 }, (_, index) => `未决事项 ${index}：${'待核实'.repeat(30)}`),
    fileAnchors: Array.from(
      { length: 20 },
      (_, index) => `dsh-plugin/lib/core/file-${index}.mjs:L${index + 1}-L${index + 20}`,
    ),
    inFlightJobRefs: [{ jobId: 'job-long', title: 'long-running' }],
    workspaceRoots: ROOTS,
  };

  const result = buildHandoffBrief(input);

  assert.equal(result.truncated, true);
  assert.ok(result.originalBytes > MAX_BRIEF_BYTES);
  assert.ok(result.finalBytes <= MAX_BRIEF_BYTES);
  assert.equal(result.finalBytes, Buffer.byteLength(result.brief, 'utf8'));
  assert.ok(result.omittedSections.length > 0);
  assert.ok(result.omittedSections.includes('decisions'));
  assert.ok(result.brief.includes('## 截断提示'));
  assert.ok(result.brief.includes(`原始 ${result.originalBytes} 字节`));
  assert.ok(result.brief.includes(`超过 ${MAX_BRIEF_BYTES} 字节上限`));
  assert.ok(result.brief.includes('未展示内容请回旧会话重新核实'));
  assert.ok(result.brief.includes(BILLING_NOTICE));
  assert.equal(result.billingNotice, BILLING_NOTICE);
  assert.ok(result.truncationNotice);
  assert.ok(result.brief.includes(result.truncationNotice));
  assert.equal(Buffer.byteLength(result.brief, 'utf8'), result.finalBytes);

  assert.deepEqual(buildHandoffBrief(input), result, 'same input must produce the same brief');
});

test('C2 brief: pathological source id is truncated by UTF-8 bytes, billing stays intact', () => {
  const result = buildHandoffBrief({
    sourceSessionId: '源'.repeat(2500),
  });

  assert.equal(result.truncated, true);
  assert.ok(result.finalBytes <= MAX_BRIEF_BYTES);
  assert.equal(result.finalBytes, Buffer.byteLength(result.brief, 'utf8'));
  assert.deepEqual(result.truncatedFields, ['sourceSessionId']);
  assert.deepEqual(result.omittedSections, []);
  assert.ok(result.brief.includes('来源会话 ID 已截断'));
  assert.ok(result.brief.includes(BILLING_NOTICE));
  assert.equal(result.brief.includes('\uFFFD'), false);
});

test('C2 verifyWorkspaceRoots: verifies every root only after complete metadata', async () => {
  const source = {
    workspaceRoots: ['E:\\work\\a', 'E:\\work\\b'],
    workspaceMetadata: {
      complete: true,
      roots: ['E:\\work\\a', 'E:\\work\\b'],
    },
  };
  const calls = [];
  const result = await verifyWorkspaceRoots(source, async (root) => {
    calls.push(root);
    return root.endsWith('a') ? { ok: true } : true;
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, null);
  assert.deepEqual(result.roots, source.workspaceRoots);
  assert.deepEqual(result.verifiedRoots, source.workspaceRoots);
  assert.deepEqual(calls, source.workspaceRoots);
});

test('C2 verifyWorkspaceRoots: empty or incomplete metadata fails without resolver calls', async () => {
  const cases = [
    {
      name: 'empty root set',
      source: { workspaceRoots: [] },
    },
    {
      name: 'metadata includes only part of the root set',
      source: {
        workspaceRoots: ['/work/a', '/work/b'],
        workspaceMetadata: [{ root: '/work/a' }],
      },
    },
    {
      name: 'explicit incomplete flag',
      source: {
        workspaceRoots: ['/work/a', '/work/b'],
        workspaceMetadataComplete: false,
      },
    },
    {
      name: 'invalid root entry',
      source: { workspaceRoots: ['/work/a', null] },
    },
  ];

  for (const item of cases) {
    let calls = 0;
    const result = await verifyWorkspaceRoots(item.source, async () => {
      calls += 1;
      return true;
    });
    assert.equal(result.ok, false, item.name);
    assert.equal(result.code, 'WORKSPACE_METADATA_UNVERIFIED', item.name);
    assert.equal(calls, 0, item.name);
  }
});

test('C2 verifyWorkspaceRoots: resolver rejection or throw fails closed', async () => {
  const source = { workspaceRoots: ['/work/a', '/work/b'] };

  const rejected = await verifyWorkspaceRoots(source, async (root) => {
    if (root === '/work/a') return true;
    return { ok: false, reason: 'root-missing' };
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'WORKSPACE_METADATA_UNVERIFIED');
  assert.deepEqual(rejected.verifiedRoots, ['/work/a']);
  assert.equal(rejected.failedRoots.length, 1);
  assert.equal(rejected.failedRoots[0].root, '/work/b');

  const thrown = await verifyWorkspaceRoots(source, async () => {
    throw new Error('resolver exploded');
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.code, 'WORKSPACE_METADATA_UNVERIFIED');
  assert.match(thrown.detail, /resolver exploded/);

  const unavailable = await verifyWorkspaceRoots(source, null);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'WORKSPACE_METADATA_UNVERIFIED');
});

test('C2 manager: unverified workspace saves local draft only and never creates', async (t) => {
  const directory = createTempDir(t);
  let createCalls = 0;
  let seedCalls = 0;
  let resolverCalls = 0;
  const createSession = async () => {
    createCalls += 1;
    return { sessionId: 'should-never-be-created' };
  };
  const seedDraft = async () => {
    seedCalls += 1;
  };
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });

  const result = await manager.startHandoff(
    managerInput(makeSource(), {
      resolver: async (root) => {
        resolverCalls += 1;
        return root.endsWith('repo-a');
      },
    }),
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'WORKSPACE_METADATA_UNVERIFIED');
  assert.equal(result.step, 'draft_local_only');
  assert.equal(result.status, 'draft_local_only');
  assert.equal(createCalls, 0);
  assert.equal(seedCalls, 0);
  assert.equal(resolverCalls, 2);
  assert.ok(result.briefMeta.finalBytes <= MAX_BRIEF_BYTES);
  assert.equal(result.unsentDraftPreserved, true);
  assert.ok(result.record.brief.length > 0);

  const persisted = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(persisted.status, 'draft_local_only');
  assert.equal(persisted.step, 'draft_local_only');
  assert.equal(persisted.targetSessionId, null);
  assert.equal(persisted.completedSteps.length, 0);

  const managerAfterRestart = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });
  const second = await managerAfterRestart.startHandoff(
    managerInput(makeSource(), {
      resolver: async () => ({ ok: false, reason: 'still-unverified' }),
    }),
  );
  assert.equal(second.step, 'draft_local_only');
  assert.equal(second.code, 'WORKSPACE_METADATA_UNVERIFIED');
  assert.equal(createCalls, 0);
  assert.equal(seedCalls, 0);

  let emptyResolverCalls = 0;
  const emptyResult = await managerAfterRestart.startHandoff(
    managerInput(
      makeSource({
        workspaceRoots: [],
        workspaceMetadata: { complete: true, roots: [] },
      }),
      {
        handoffKey: 'empty-workspace-key',
        resolver: async () => {
          emptyResolverCalls += 1;
          return true;
        },
      },
    ),
  );
  assert.equal(emptyResult.step, 'draft_local_only');
  assert.equal(emptyResult.code, 'WORKSPACE_METADATA_UNVERIFIED');
  assert.equal(emptyResolverCalls, 0);
  assert.equal(createCalls, 0);
});

test('C2 manager: concurrent double-click shares handoffId and creates once', async (t) => {
  const directory = createTempDir(t);
  let createCalls = 0;
  let seedCalls = 0;
  let lastCreatePayload = null;
  let lastSeedPayload = null;
  const createSession = async (payload) => {
    createCalls += 1;
    lastCreatePayload = payload;
    return { sessionId: 'target-double-click' };
  };
  const seedDraft = async (payload) => {
    seedCalls += 1;
    lastSeedPayload = payload;
    return { ok: true };
  };
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });
  const source = makeSource();
  const input = managerInput(source);

  const [first, second] = await Promise.all([
    manager.startHandoff(input),
    manager.startHandoff(input),
  ]);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.step, 'draft_seeded');
  assert.equal(second.step, 'draft_seeded');
  assert.equal(first.handoffId, second.handoffId);
  assert.equal(first.targetSessionId, 'target-double-click');
  assert.equal(second.targetSessionId, 'target-double-click');
  assert.equal(createCalls, 1);
  assert.equal(seedCalls, 1);
  assert.equal(lastCreatePayload.handoffId, first.handoffId);
  assert.ok(lastCreatePayload.idempotencyKey);
  assert.equal(lastSeedPayload.handoffId, first.handoffId);
  assert.equal(lastSeedPayload.draft, first.brief);

  const third = await manager.startHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(third.ok, true);
  assert.equal(third.step, 'draft_seeded');
  assert.equal(third.handoffId, first.handoffId);
  assert.equal(createCalls, 1);
  assert.equal(seedCalls, 1);

  const record = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(record.handoffId, first.handoffId);
  assert.deepEqual(record.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
    HANDOFF_STATE.DRAFT_SEEDED,
  ]);

  const managerAfterRestart = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });
  const afterRestart = await managerAfterRestart.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(afterRestart.ok, true);
  assert.equal(afterRestart.step, 'draft_seeded');
  assert.equal(createCalls, 1);
  assert.equal(seedCalls, 1);
});

test('C2 manager: seed failure after create resumes by seeding only', async (t) => {
  const directory = createTempDir(t);
  let createCalls = 0;
  let seedCalls = 0;
  let seedShouldFail = true;
  const drafts = [];
  const createSession = async () => {
    createCalls += 1;
    return { sessionId: 'target-recover' };
  };
  const seedDraft = async (payload) => {
    seedCalls += 1;
    drafts.push(payload.draft);
    if (seedShouldFail) throw new Error('connection lost while seeding');
    return { ok: true };
  };
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });
  const source = makeSource();

  const failed = await manager.startHandoff(managerInput(source));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'SEED_DRAFT_FAILED');
  assert.equal(failed.step, HANDOFF_STATE.SESSION_CREATED);
  assert.equal(failed.targetSessionId, 'target-recover');
  assert.deepEqual(failed.targetWorkspaceRoots, ROOTS);
  assert.equal(createCalls, 1);
  assert.equal(seedCalls, 1);
  assert.match(failed.error, /connection lost/);

  const failedRecord = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(failedRecord.status, HANDOFF_STATE.SESSION_CREATED);
  assert.equal(failedRecord.targetSessionId, 'target-recover');
  assert.equal(failedRecord.lastError.code, 'SEED_DRAFT_FAILED');
  assert.equal(failedRecord.lastError.step, HANDOFF_STATE.SESSION_CREATED);
  assert.ok(failedRecord.brief.length > 0);
  assert.deepEqual(failedRecord.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
  ]);
  assert.deepEqual(failedRecord.unsentDraft, source.unsentDraft);

  seedShouldFail = false;
  const managerAfterRestart = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });
  const recovered = await managerAfterRestart.startHandoff(managerInput(makeSource()));

  assert.equal(recovered.ok, true);
  assert.equal(recovered.step, HANDOFF_STATE.DRAFT_SEEDED);
  assert.equal(recovered.targetSessionId, 'target-recover');
  assert.equal(createCalls, 1, 'resume must not call createSession again');
  assert.equal(seedCalls, 2);
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0], drafts[1], 'the exact draft must be seeded on retry');
  assert.equal(drafts[1], failedRecord.brief);

  const finalRecord = managerAfterRestart.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(finalRecord.status, HANDOFF_STATE.DRAFT_SEEDED);
  assert.equal(finalRecord.targetSessionId, 'target-recover');
  assert.equal(finalRecord.createAttempts, 1);
  assert.equal(finalRecord.seedAttempts, 2);
  assert.equal(finalRecord.lastError, null);
  assert.deepEqual(finalRecord.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
    HANDOFF_STATE.DRAFT_SEEDED,
  ]);
  assert.deepEqual(finalRecord.unsentDraft, source.unsentDraft);
  assert.deepEqual(finalRecord.targetWorkspaceRoots, ROOTS);
});

test('C2 manager: in-flight jobs stay owned by source and unsent draft is untouched', async (t) => {
  const directory = createTempDir(t);
  const source = makeSource();
  const sourceBefore = structuredClone(source);
  let observedCreatePayload = null;
  let observedSeedPayload = null;
  const createSession = async (payload) => {
    observedCreatePayload = payload;
    return { sessionId: 'target-multi-root' };
  };
  const seedDraft = async (payload) => {
    observedSeedPayload = payload;
  };
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession,
    seedDraft,
  });

  const result = await manager.startHandoff(managerInput(source));
  assert.equal(result.ok, true);
  assert.equal(result.step, HANDOFF_STATE.DRAFT_SEEDED);

  assert.deepEqual(observedCreatePayload.workspaceRoots, ROOTS);
  assert.deepEqual(observedCreatePayload.sourceSessionSnapshot.workspaceRoots, ROOTS);
  assert.equal(
    Object.prototype.hasOwnProperty.call(observedCreatePayload.sourceSessionSnapshot, 'unsentDraft'),
    false,
    'unsent draft content must not be sent to the new session creator',
  );
  assert.ok(observedSeedPayload.brief.includes('job-1'));
  assert.ok(observedSeedPayload.brief.includes('"readOnly":true'));
  assert.ok(observedSeedPayload.brief.includes(`"ownerSessionId":"${SOURCE_ID}"`));

  const record = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.deepEqual(record.targetWorkspaceRoots, ROOTS);
  assert.deepEqual(record.workspaceRoots, ROOTS);
  assert.equal(record.inFlightJobs.length, 1);
  assert.equal(record.inFlightJobs[0].jobId, 'job-1');
  assert.equal(record.inFlightJobs[0].ownerSessionId, SOURCE_ID);
  assert.notEqual(record.inFlightJobs[0].ownerSessionId, 'input-owner-must-not-win');
  assert.equal(record.inFlightJobs[0].readOnlyReference, true);
  assert.equal(record.inFlightJobRefs.length, 1);
  assert.equal(record.inFlightJobRefs[0].ownerSessionId, SOURCE_ID);
  assert.equal(record.inFlightJobRefs[0].readOnly, true);
  assert.equal(record.unsentDraftPreserved, true);
  assert.deepEqual(record.unsentDraft, sourceBefore.unsentDraft);
  assert.deepEqual(record.sourceSessionSnapshot.unsentDraft, sourceBefore.unsentDraft);
  assert.equal(record.oldSessionPreserved, true);
  assert.equal(record.archiveOldSession, false);
  assert.deepEqual(record.reassignments, []);
  assert.deepEqual(source, sourceBefore, 'the source session object must not be mutated');

  const resumed = await manager.startHandoff(managerInput(source));
  assert.equal(resumed.ok, true);
  const afterResume = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(afterResume.inFlightJobs[0].ownerSessionId, SOURCE_ID);
  assert.equal(afterResume.reassignments.length, 0);
  assert.deepEqual(afterResume.unsentDraft, sourceBefore.unsentDraft);
  assert.equal(afterResume.unsentDraftPreserved, true);

  const forged = await manager.reassignInFlightJob({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
    jobId: 'job-1',
    targetSessionId: 'target-multi-root',
    previousOwnerSessionId: 'forged-owner',
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'IN_FLIGHT_JOB_OWNER_MISMATCH');
  const afterForged = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(afterForged.inFlightJobs[0].ownerSessionId, SOURCE_ID);
  assert.equal(afterForged.reassignments.length, 0);

  const reassigned = await manager.reassignInFlightJob({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
    jobId: 'job-1',
    targetSessionId: 'target-multi-root',
  });
  assert.equal(reassigned.ok, true);
  assert.equal(reassigned.reassignment.previousOwnerSessionId, SOURCE_ID);
  assert.equal(reassigned.reassignment.ownerSessionId, 'target-multi-root');
  assert.equal(reassigned.reassignment.explicit, true);
  const afterReassign = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(afterReassign.inFlightJobs[0].ownerSessionId, 'target-multi-root');
  assert.equal(afterReassign.inFlightJobs[0].previousOwnerSessionId, SOURCE_ID);
  assert.equal(afterReassign.inFlightJobRefs[0].ownerSessionId, 'target-multi-root');
  assert.equal(afterReassign.reassignments.length, 1);
  assert.deepEqual(afterReassign.unsentDraft, sourceBefore.unsentDraft);
  assert.equal(afterReassign.unsentDraftPreserved, true);

  const duplicateReassign = await manager.reassignInFlightJob({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
    jobId: 'job-1',
    targetSessionId: 'target-multi-root',
  });
  assert.equal(duplicateReassign.ok, true);
  assert.equal(duplicateReassign.reassignment.previousOwnerSessionId, SOURCE_ID);
  assert.equal(manager.getRecord(SOURCE_ID, HANDOFF_KEY).reassignments.length, 1);
});

test('C2 manager: archive is opt-in and old session preservation stays the default', async (t) => {
  const directory = createTempDir(t);
  let targetSequence = 0;
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession: async () => {
      targetSequence += 1;
      return { sessionId: `target-archive-${targetSequence}` };
    },
    seedDraft: async () => {},
  });

  const defaultResult = await manager.startHandoff(
    managerInput(makeSource(), { handoffKey: 'archive-default' }),
  );
  assert.equal(defaultResult.ok, true);
  assert.equal(defaultResult.record.archiveOldSession, false);
  assert.equal(defaultResult.record.oldSessionPreserved, true);
  assert.equal(defaultResult.record.oldSessionArchived, false);

  const explicitResult = await manager.startHandoff(
    managerInput(makeSource(), {
      handoffKey: 'archive-explicit',
      archiveOldSession: true,
    }),
  );
  assert.equal(explicitResult.ok, true);
  assert.equal(explicitResult.record.archiveOldSession, true);
  assert.equal(explicitResult.record.oldSessionPreserved, true);
  assert.equal(explicitResult.record.oldSessionArchived, false);
});

test('C2 manager: send is a strict final step and never fires twice', async (t) => {
  const directory = createTempDir(t);
  let sendCalls = 0;
  let sendPayload = null;
  const manager = new HandoffDraftManager({
    stateDir: directory,
    createSession: async () => ({ sessionId: 'target-send' }),
    seedDraft: async () => {},
    sendFirstMessage: async (payload) => {
      sendCalls += 1;
      sendPayload = payload;
      return { ok: true };
    },
  });

  const missing = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'HANDOFF_DRAFT_NOT_FOUND');

  const prepared = await manager.prepareDraft(managerInput(makeSource()));
  assert.equal(prepared.ok, true);
  assert.equal(prepared.step, HANDOFF_STATE.DRAFT_PREPARED);
  assert.deepEqual(prepared.completedSteps, [HANDOFF_STATE.DRAFT_PREPARED]);

  const tooEarly = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(tooEarly.ok, false);
  assert.equal(tooEarly.code, 'INVALID_HANDOFF_STATE');
  assert.equal(tooEarly.step, HANDOFF_STATE.DRAFT_PREPARED);
  assert.equal(sendCalls, 0);

  const seeded = await manager.continueHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(seeded.ok, true);
  assert.equal(seeded.step, HANDOFF_STATE.DRAFT_SEEDED);
  assert.deepEqual(seeded.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
    HANDOFF_STATE.DRAFT_SEEDED,
  ]);

  const sent = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.step, HANDOFF_STATE.SENT);
  assert.equal(sendCalls, 1);
  assert.equal(sendPayload.startsModelBilling, true);
  assert.equal(sendPayload.billingNotice, BILLING_NOTICE);
  assert.equal(sendPayload.draft, sent.brief);
  assert.deepEqual(sent.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
    HANDOFF_STATE.DRAFT_SEEDED,
    HANDOFF_STATE.SENT,
  ]);

  const repeated = await manager.sendHandoff({
    sourceSessionId: SOURCE_ID,
    handoffKey: HANDOFF_KEY,
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.step, HANDOFF_STATE.SENT);
  assert.equal(sendCalls, 1);
  const finalRecord = manager.getRecord(SOURCE_ID, HANDOFF_KEY);
  assert.equal(finalRecord.sendAttempts, 1);
  assert.deepEqual(finalRecord.completedSteps, [
    HANDOFF_STATE.DRAFT_PREPARED,
    HANDOFF_STATE.SESSION_CREATED,
    HANDOFF_STATE.DRAFT_SEEDED,
    HANDOFF_STATE.SENT,
  ]);
});
