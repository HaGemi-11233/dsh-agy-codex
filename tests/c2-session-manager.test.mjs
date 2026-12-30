/**
 * Batch C / C-2 验收测试：双向桥会话管理器核心。
 *
 * 覆盖评审验收清单 C1（同工作区多目录归组、展示意愿与待处理严格分离、
 * 获授权窗口直达提醒、pin/接管后停止自动折叠）与 C3（文件改写/压缩/
 * 跨会话重读放行、批处理回包精简、DSH 反向外派任务历史与结果引用）。
 *
 * 全部为进程内单元测试：真实临时目录 + 隔离状态文件，不启动任何子进程，
 * 不读写真实用户目录。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BridgeSessionManager,
  compactBatchPayload,
  evaluateRereadNeed,
  isWithinWorkspaceRoot,
  normalizeDisplayPreference,
  normalizeSessionPath,
} from '../dsh-plugin/lib/core/session-manager.mjs';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-codex-c2-'));
const WS_A = path.join(sandbox, 'workspace-a');
const WS_B = path.join(sandbox, 'workspace-b');
const WS_C = path.join(sandbox, 'workspace-c-unregistered');
const SUB_A_APP = path.join(WS_A, 'packages', 'app');
const SUB_A_LIB = path.join(WS_A, 'packages', 'lib');
const SUB_B_API = path.join(WS_B, 'services', 'api');
const SUB_C = path.join(WS_C, 'scratch');
for (const dir of [WS_A, WS_B, WS_C, SUB_A_APP, SUB_A_LIB, SUB_B_API, SUB_C]) {
  fs.mkdirSync(dir, { recursive: true });
}
after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

let stateSeq = 0;
function newStatePath(label = 'state') {
  stateSeq += 1;
  return path.join(sandbox, 'state', `${label}-${stateSeq}.json`);
}

test('C1: 路径规范化兼容 Windows 盘符/斜杠并保留 POSIX 大小写', () => {
  assert.equal(normalizeSessionPath('E:\\Mock\\Workspace\\Sub\\'), 'e:/mock/workspace/sub');
  assert.equal(normalizeSessionPath('e:/mock/workspace/sub'), 'e:/mock/workspace/sub');
  assert.equal(normalizeSessionPath('E:/Repo//Sub/./x/../y/'), 'e:/repo/sub/y');
  assert.equal(normalizeSessionPath('C:'), 'c:/');
  assert.equal(normalizeSessionPath('/home/User/Repo/'), '/home/User/Repo');
  assert.equal(normalizeSessionPath('/home/User/a/../Repo/'), '/home/User/Repo');
  assert.notEqual(normalizeSessionPath('/home/User/Repo'), normalizeSessionPath('/home/user/repo'));
  assert.equal(normalizeSessionPath('\\\\Server\\Share\\Dir\\'), '//server/share/dir');
  assert.equal(normalizeSessionPath('\\\\?\\E:\\Repo\\Sub'), 'e:/repo/sub');

  assert.equal(isWithinWorkspaceRoot('E:\\Repo\\Sub', 'e:/repo'), true);
  assert.equal(isWithinWorkspaceRoot('E:\\Repo-2', 'e:/repo'), false);
  assert.equal(isWithinWorkspaceRoot('/home/User/Repo/Sub', '/home/User/Repo'), true);
  assert.equal(isWithinWorkspaceRoot('/home/User/Repo-2', '/home/User/Repo'), false);
  assert.equal(isWithinWorkspaceRoot('/home/user/repo', '/home/User/Repo'), false);

  assert.deepEqual(
    normalizeDisplayPreference({ autoFold: true, pinned: true, hostArchived: true }),
    { autoFold: false, pinned: true, hostArchived: true, manualTakeover: false },
  );
  assert.deepEqual(
    normalizeDisplayPreference({ autoFold: true, manualTakeover: true }),
    { autoFold: false, pinned: false, hostArchived: false, manualTakeover: true },
  );
});

test('C1: 两个工作区各含多个子目录/slug 时安全归组，不改 cwd、不混工作区', () => {
  const manager = new BridgeSessionManager({
    statePath: newStatePath('group'),
    workspaceRoots: [WS_A, WS_B],
  });
  const cwdById = {
    'a-app': SUB_A_APP,
    'a-lib': SUB_A_LIB,
    'a-root': WS_A,
    'a-slug': path.join(SUB_A_APP, 'nested'),
    'b-api': SUB_B_API,
    'b-root': WS_B,
    'c-other': SUB_C,
  };
  for (const [sessionId, cwd] of Object.entries(cwdById)) {
    manager.upsertSession({
      sessionId,
      provider: 'dsh',
      cwd,
      ...(sessionId === 'a-slug' ? { slug: 'release-notes', title: 'Release notes' } : {}),
    });
  }

  for (const [sessionId, cwd] of Object.entries(cwdById)) {
    assert.equal(manager.getSession(sessionId).cwd, cwd, `cwd must stay byte-identical for ${sessionId}`);
  }

  const groups = manager.listWorkspaceGroups();
  const byRoot = new Map(groups.map((group) => [normalizeSessionPath(group.workspaceRoot), group]));

  const groupA = byRoot.get(normalizeSessionPath(WS_A));
  assert.ok(groupA, 'workspace A group must exist');
  assert.equal(groupA.registered, true);
  assert.deepEqual(groupA.sessionIds, ['a-app', 'a-lib', 'a-root', 'a-slug']);
  assert.equal(groupA.workspaceRoot, WS_A);
  assert.deepEqual(
    manager.listSessions({ workspaceRoot: WS_A }).map((session) => session.sessionId),
    ['a-app', 'a-lib', 'a-root', 'a-slug'],
  );

  const groupB = byRoot.get(normalizeSessionPath(WS_B));
  assert.ok(groupB, 'workspace B group must exist');
  assert.equal(groupB.registered, true);
  assert.deepEqual(groupB.sessionIds, ['b-api', 'b-root']);
  assert.equal(groupB.workspaceRoot, WS_B);

  const groupC = byRoot.get(normalizeSessionPath(SUB_C));
  assert.ok(groupC, 'unregistered subdirectory gets its own isolated group');
  assert.equal(groupC.registered, false);
  assert.deepEqual(groupC.sessionIds, ['c-other']);
  assert.equal(groupC.workspaceRoot, SUB_C);

  assert.deepEqual(
    groups.map((group) => group.sessionIds).sort(),
    [['a-app', 'a-lib', 'a-root', 'a-slug'], ['b-api', 'b-root'], ['c-other']].sort(),
    'sessions from different workspaces must never share a group',
  );
  assert.equal(groupA.sessionIds.some((sessionId) => sessionId.startsWith('b-')), false);
  assert.equal(groupA.sessionIds.some((sessionId) => sessionId.startsWith('c-')), false);
  assert.equal(groupB.sessionIds.some((sessionId) => sessionId.startsWith('a-')), false);
  assert.equal(groupB.sessionIds.some((sessionId) => sessionId.startsWith('c-')), false);
  assert.equal(groupC.sessionIds.some((sessionId) => sessionId.startsWith('a-')), false);
  assert.equal(groupC.sessionIds.some((sessionId) => sessionId.startsWith('b-')), false);
  assert.equal(manager.getSession('a-slug').slug, 'release-notes');
  assert.equal(manager.getSession('a-slug').title, 'Release notes');
});

test('C1: 双工作区审批/提问只对获授权窗口直达提醒，并可定位与解除', () => {
  const manager = new BridgeSessionManager({
    statePath: newStatePath('alerts'),
    workspaceRoots: [WS_A, WS_B],
  });
  manager.upsertSession({ sessionId: 'a-session', cwd: SUB_A_APP });
  manager.upsertSession({ sessionId: 'b-session', cwd: SUB_B_API });

  const approval = manager.requestApproval('a-session', {
    approvalId: 'ap-42',
    targetAnchor: 'workspace-a/session/a-session#approval-42',
    inlineActionSupported: true,
  });
  const ask = manager.requestAsk('b-session', {
    askId: 'ask-7',
    targetAnchor: 'workspace-b/session/b-session#ask-7',
    inlineActionSupported: false,
  });
  assert.equal(approval.id, 'ap-42');
  assert.equal(ask.id, 'ask-7');

  const alertsForA = manager.buildAttentionAlerts([WS_A]);
  assert.equal(alertsForA.length, 1);
  assert.deepEqual(
    {
      sessionId: alertsForA[0].sessionId,
      workspaceRoot: alertsForA[0].workspaceRoot,
      actionType: alertsForA[0].actionType,
      targetAnchor: alertsForA[0].targetAnchor,
      inlineActionSupported: alertsForA[0].inlineActionSupported,
    },
    {
      sessionId: 'a-session',
      workspaceRoot: WS_A,
      actionType: 'approval',
      targetAnchor: 'workspace-a/session/a-session#approval-42',
      inlineActionSupported: true,
    },
  );
  assert.equal(alertsForA[0].pendingId, 'ap-42');

  // 原窗口的 cwd 可能是工作区子目录：仍归属于该注册工作区并能拿到提醒。
  assert.equal(manager.buildAttentionAlerts([SUB_A_APP]).length, 1);
  assert.equal(manager.buildAttentionAlerts([SUB_A_APP])[0].sessionId, 'a-session');

  const alertsForB = manager.buildAttentionAlerts([WS_B]);
  assert.equal(alertsForB.length, 1);
  assert.equal(alertsForB[0].sessionId, 'b-session');
  assert.equal(alertsForB[0].actionType, 'ask');
  assert.equal(alertsForB[0].inlineActionSupported, false);
  assert.equal(alertsForB[0].targetAnchor, 'workspace-b/session/b-session#ask-7');

  assert.deepEqual(manager.buildAttentionAlerts([WS_C]), []);
  assert.equal(manager.buildAttentionAlerts([WS_A, WS_B]).length, 2);
  assert.equal(manager.buildAttentionAlerts([WS_A, WS_B])[0].actionType, 'approval');

  assert.equal(manager.getAttentionState('a-session').pendingApproval, true);
  assert.equal(manager.getAttentionState('a-session').pendingAsk, false);
  assert.equal(manager.getAttentionState('b-session').pendingAsk, true);

  assert.equal(manager.resolveApproval('a-session', 'ap-42'), true);
  assert.equal(manager.resolveApproval('a-session', 'ap-42'), false);
  assert.deepEqual(manager.buildAttentionAlerts([WS_A]), []);
  assert.equal(manager.getAttentionState('a-session').pendingApproval, false);
  assert.equal(manager.getAttentionState('a-session').needsHuman, false);

  assert.equal(manager.resolveAsk('b-session', 'ask-7'), true);
  assert.deepEqual(manager.buildAttentionAlerts([WS_A, WS_B]), []);
});

test('C1: 待处理提醒不改写 displayPreference，结束后按原偏好恢复', () => {
  const manager = new BridgeSessionManager({
    statePath: newStatePath('pending'),
    workspaceRoots: [WS_A],
  });
  manager.upsertSession({ sessionId: 'auto-folded', cwd: SUB_A_APP });
  manager.upsertSession({ sessionId: 'pinned-archived', cwd: SUB_A_LIB });

  manager.setDisplayPreference('auto-folded', { autoFold: true });
  manager.setDisplayPreference('pinned-archived', { pinned: true, hostArchived: true });
  const autoFoldedBefore = manager.getDisplayPreference('auto-folded');
  const pinnedArchivedBefore = manager.getDisplayPreference('pinned-archived');
  assert.deepEqual(autoFoldedBefore, {
    autoFold: true,
    pinned: false,
    hostArchived: false,
    manualTakeover: false,
  });
  assert.deepEqual(pinnedArchivedBefore, {
    autoFold: false,
    pinned: true,
    hostArchived: true,
    manualTakeover: false,
  });
  assert.equal(manager.getSession('auto-folded').hiddenByAutoFold, true);

  manager.requestAsk('auto-folded', { askId: 'ask-1' });
  assert.deepEqual(manager.getDisplayPreference('auto-folded'), autoFoldedBefore);
  assert.equal(manager.getSession('auto-folded').hiddenByAutoFold, false);

  manager.resolveAsk('auto-folded', 'ask-1');
  assert.deepEqual(manager.getDisplayPreference('auto-folded'), autoFoldedBefore);
  assert.equal(manager.getSession('auto-folded').hiddenByAutoFold, true);
  assert.equal(manager.getAttentionState('auto-folded').pendingAsk, false);

  manager.requestApproval('pinned-archived', { approvalId: 'ap-2' });
  assert.equal(manager.buildAttentionAlerts([WS_A]).length, 1);
  assert.deepEqual(manager.getDisplayPreference('pinned-archived'), pinnedArchivedBefore);

  manager.resolveApproval('pinned-archived', 'ap-2');
  assert.deepEqual(manager.getDisplayPreference('pinned-archived'), pinnedArchivedBefore);
  assert.equal(manager.getSession('pinned-archived').hiddenByAutoFold, false);
  assert.equal(manager.getDisplayPreference('pinned-archived').hostArchived, true);
  assert.equal(manager.getDisplayPreference('pinned-archived').pinned, true);
});

test('C1: 机器追发保留 displayPreference，pin/接管后自动折叠策略不再隐藏', () => {
  let clock = 1_700_000_000_000;
  const manager = new BridgeSessionManager({
    statePath: newStatePath('fold'),
    workspaceRoots: [WS_A],
    now: () => clock,
  });
  for (const [sessionId, cwd] of [
    ['pin-me', SUB_A_APP],
    ['take-me', SUB_A_LIB],
    ['archived', WS_A],
    ['pending', path.join(WS_A, 'pending')],
  ]) {
    manager.upsertSession({ sessionId, cwd });
  }
  for (const sessionId of ['pin-me', 'take-me', 'archived', 'pending']) {
    manager.recordMachineActivity(sessionId, {
      status: 'completed',
      progress: `done-${sessionId}`,
    });
  }
  manager.requestAsk('pending', { askId: 'ask-pending' });
  manager.setHostArchived('archived', true);

  clock += 60_000;
  const firstFold = manager.applyAutoFoldPolicy({ maxIdleMs: 1_000 });
  assert.deepEqual([...firstFold].sort(), ['pin-me', 'take-me']);
  assert.equal(manager.getDisplayPreference('pin-me').autoFold, true);
  assert.equal(manager.getDisplayPreference('take-me').autoFold, true);
  assert.equal(manager.getDisplayPreference('archived').autoFold, false);
  assert.equal(manager.getDisplayPreference('archived').hostArchived, true);
  assert.equal(manager.getDisplayPreference('pending').autoFold, false);

  // 固定后立即停止自动隐藏，机器继续追发不得改写展示意愿。
  const pinnedPref = manager.pin('pin-me', true);
  assert.deepEqual(pinnedPref, {
    autoFold: false,
    pinned: true,
    hostArchived: false,
    manualTakeover: false,
  });
  manager.recordMachineActivity('pin-me', { status: 'running', progress: 'retry' });
  assert.deepEqual(manager.getDisplayPreference('pin-me'), pinnedPref);
  manager.recordMachineActivity('pin-me', { status: 'completed', progress: 'done-again' });
  assert.deepEqual(manager.getDisplayPreference('pin-me'), pinnedPref);
  assert.equal(manager.getSession('pin-me').hiddenByAutoFold, false);

  // 人工接管后立即停止自动隐藏，机器继续追发不得改写展示意愿。
  const takeoverPref = manager.markManualTakeover('take-me', true);
  assert.deepEqual(takeoverPref, {
    autoFold: false,
    pinned: false,
    hostArchived: false,
    manualTakeover: true,
  });
  manager.recordMachineActivity('take-me', { status: 'completed', progress: 'done-3' });
  assert.deepEqual(manager.getDisplayPreference('take-me'), takeoverPref);
  assert.equal(manager.getSession('take-me').hiddenByAutoFold, false);

  clock += 120_000;
  assert.deepEqual(manager.applyAutoFoldPolicy({ maxIdleMs: 1_000 }), []);
  assert.equal(manager.getDisplayPreference('pin-me').autoFold, false);
  assert.equal(manager.getDisplayPreference('take-me').autoFold, false);
  assert.equal(manager.getDisplayPreference('archived').autoFold, false);
  assert.equal(manager.getDisplayPreference('archived').hostArchived, true);
  assert.equal(manager.getDisplayPreference('pending').autoFold, false);
  assert.equal(manager.getAttentionState('pending').pendingAsk, true);

  manager.recordMachineActivity('archived', { status: 'completed', progress: 'still archived' });
  assert.equal(manager.getDisplayPreference('archived').hostArchived, true);
  assert.equal(manager.getDisplayPreference('archived').autoFold, false);
  assert.equal(manager.getSession('pending').hiddenByAutoFold, false);
});

test('C1: displayPreference 原子同步落盘并在重启后恢复', () => {
  const statePath = newStatePath('persist');
  const manager = new BridgeSessionManager({
    statePath,
    workspaceRoots: [WS_A],
  });
  manager.upsertSession({ sessionId: 's1', cwd: SUB_A_APP });
  manager.upsertSession({ sessionId: 's2', cwd: SUB_A_LIB });
  manager.setDisplayPreference('s1', { autoFold: true });
  manager.pin('s2', true);
  manager.setHostArchived('s2', true);

  const expected1 = manager.getDisplayPreference('s1');
  const expected2 = manager.getDisplayPreference('s2');
  assert.equal(fs.existsSync(statePath), true);
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.deepEqual(persisted.displayPreferences.s1, expected1);
  assert.deepEqual(persisted.displayPreferences.s2, expected2);
  assert.deepEqual(
    fs.readdirSync(path.dirname(statePath)).filter((name) => name.endsWith('.tmp')),
    [],
    'atomic write must not leave temp files behind',
  );

  const reopened = new BridgeSessionManager({
    statePath,
    workspaceRoots: [WS_A],
  });
  reopened.upsertSession({ sessionId: 's1', cwd: SUB_A_APP });
  reopened.upsertSession({ sessionId: 's2', cwd: SUB_A_LIB });
  assert.deepEqual(reopened.getDisplayPreference('s1'), expected1);
  assert.deepEqual(reopened.getDisplayPreference('s2'), expected2);
  assert.equal(reopened.getSession('s1').hiddenByAutoFold, true);
  assert.equal(reopened.getSession('s2').hiddenByAutoFold, false);
});

test('C3: 文件改写/压缩/跨会话/路径变化均放行重读，仅未变化时才去重', () => {
  const baseRef = {
    path: '/repo/src/app.js',
    sessionId: 'session-a',
    mtimeMs: 1000,
    size: 4096,
    sha256: 'a'.repeat(64),
  };

  const unchanged = evaluateRereadNeed(baseRef, { ...baseRef, compacted: false });
  assert.equal(unchanged.shouldReread, false);
  assert.equal(unchanged.allowed, false);
  assert.equal(unchanged.blocked, true);
  assert.equal(unchanged.reason, 'unchanged');
  assert.deepEqual(unchanged.reasons, []);
  assert.equal(unchanged.currentVersion.mtimeMs, 1000);
  assert.equal(unchanged.currentVersion.sha256, 'a'.repeat(64));
  assert.ok(unchanged.currentVersion.versionKey.startsWith('v1:'));
  assert.ok(unchanged.previousVersion.versionKey.startsWith('v1:'));

  const mtimeChanged = evaluateRereadNeed(baseRef, { ...baseRef, mtimeMs: 1001 });
  assert.equal(mtimeChanged.shouldReread, true);
  assert.equal(mtimeChanged.blocked, false);
  assert.ok(mtimeChanged.reasons.includes('mtime_changed'));
  assert.equal(mtimeChanged.currentVersion.mtimeMs, 1001);

  const sizeChanged = evaluateRereadNeed(baseRef, { ...baseRef, size: 4097 });
  assert.equal(sizeChanged.shouldReread, true);
  assert.ok(sizeChanged.reasons.includes('size_changed'));
  assert.equal(sizeChanged.currentVersion.size, 4097);

  const shaChanged = evaluateRereadNeed(baseRef, { ...baseRef, sha256: 'b'.repeat(64) });
  assert.equal(shaChanged.shouldReread, true);
  assert.ok(shaChanged.reasons.includes('sha256_changed'));
  assert.equal(shaChanged.currentVersion.sha256, 'b'.repeat(64));

  const compacted = evaluateRereadNeed(baseRef, { ...baseRef, compacted: true });
  assert.equal(compacted.shouldReread, true);
  assert.ok(compacted.reasons.includes('context_compacted'));
  assert.equal(compacted.currentVersion.compacted, true);

  const crossSession = evaluateRereadNeed(baseRef, { ...baseRef, sessionId: 'session-b' });
  assert.equal(crossSession.shouldReread, true);
  assert.ok(crossSession.reasons.includes('session_changed'));
  assert.equal(crossSession.currentVersion.sessionId, 'session-b');

  const moved = evaluateRereadNeed(baseRef, { ...baseRef, path: '/repo/src/other.js' });
  assert.equal(moved.shouldReread, true);
  assert.ok(moved.reasons.includes('path_changed'));

  const initial = evaluateRereadNeed(null, baseRef);
  assert.equal(initial.shouldReread, true);
  assert.equal(initial.reason, 'initial_read');
  assert.equal(initial.previousVersion, null);
  assert.equal(initial.currentVersion.sha256, 'a'.repeat(64));

  const missingSession = evaluateRereadNeed({ ...baseRef, sessionId: undefined }, baseRef);
  assert.equal(missingSession.shouldReread, true);
  assert.ok(missingSession.reasons.includes('session_unknown'));

  const windowsRef = { ...baseRef, path: 'E:\\Repo\\Src\\App.js' };
  const windowsCurrent = { ...baseRef, path: 'e:/repo/src/app.js' };
  const windowsUnchanged = evaluateRereadNeed(windowsRef, windowsCurrent);
  assert.equal(windowsUnchanged.shouldReread, false);
  assert.equal(windowsUnchanged.reason, 'unchanged');
});

test('C3: 批处理部分失败时精简回包保留失败项、截断标记、游标与结果引用', () => {
  const resultDir = path.join(sandbox, 'results');
  fs.mkdirSync(resultDir, { recursive: true });
  const successes = Array.from({ length: 8 }, (_, index) => ({
    jobId: `job-${index}`,
    provider: index % 2 === 0 ? 'agy' : 'codex',
    status: 'completed',
    progress: `p-${index}`,
    resultPath: path.join(resultDir, `job-${index}.md`),
    output: 'x'.repeat(500),
    title: `task-${index}`,
  }));
  successes[1].resultRef = {
    jobId: 'job-1',
    resultPath: successes[1].resultPath,
    ref: 'ref://job-1',
  };
  const inlineFailure = {
    jobId: 'job-fail-inline',
    provider: 'codex',
    status: 'failed',
    failed: true,
    resultPath: path.join(resultDir, 'fail-inline.md'),
    error: { message: 'boom' },
    stderr: 'trace',
  };
  const items = [
    ...successes.slice(0, 4),
    inlineFailure,
    ...successes.slice(4),
  ];
  const failedExplicit = [
    {
      jobId: 'job-fail-a',
      provider: 'agy',
      status: 'timed_out',
      resultPath: path.join(resultDir, 'fail-a.md'),
      error: { message: 'timeout' },
      stderr: 'timed out',
    },
    {
      jobId: 'job-fail-b',
      provider: 'codex',
      ok: false,
      resultPath: path.join(resultDir, 'fail-b.md'),
      resultRef: {
        jobId: 'job-fail-b',
        resultPath: path.join(resultDir, 'fail-b.md'),
        ref: 'ref://fail-b',
      },
    },
  ];
  const payload = {
    ok: false,
    items,
    failedItems: failedExplicit,
    truncated: false,
    nextCursor: 'cursor-page-2',
    nextLine: 88,
    total: 10,
    extra: 'drop-me',
  };
  const snapshot = JSON.parse(JSON.stringify(payload));

  const compact = compactBatchPayload(payload, { maxItems: 3 });
  assert.equal(compact.ok, false);
  assert.equal(compact.items.length, 3);
  assert.equal(compact.items.every((item) => item.status === 'completed'), true);
  for (const item of compact.items) {
    assert.equal(item.resultRef.jobId, item.jobId);
    assert.equal(item.resultRef.resultPath, item.resultPath);
    assert.equal(Object.hasOwn(item, 'output'), false, 'success payload must be slimmed');
    assert.equal(item.title, `task-${item.jobId.split('-')[1]}`);
  }
  assert.equal(compact.items[1].resultRef.ref, 'ref://job-1');
  assert.equal(compact.failedItems.length, 3);
  assert.deepEqual(
    compact.failedItems.map((item) => item.jobId).sort(),
    ['job-fail-a', 'job-fail-b', 'job-fail-inline'],
  );
  for (const item of compact.failedItems) {
    assert.equal(item.resultRef.jobId, item.jobId);
    assert.equal(item.resultRef.resultPath, item.resultPath);
  }
  const inline = compact.failedItems.find((item) => item.jobId === 'job-fail-inline');
  assert.equal(inline.stderr, 'trace');
  assert.deepEqual(inline.error, { message: 'boom' });
  const explicitB = compact.failedItems.find((item) => item.jobId === 'job-fail-b');
  assert.equal(explicitB.resultRef.ref, 'ref://fail-b');

  assert.equal(compact.truncated, true);
  assert.equal(compact.nextCursor, 'cursor-page-2');
  assert.equal(compact.nextLine, 88);
  assert.equal(compact.total, 10);
  assert.equal(Object.hasOwn(compact, 'extra'), false);
  assert.deepEqual(payload, snapshot, 'compactBatchPayload must not mutate its input');
});

test('C3: compactBatchPayload 支持数组入参、零上限与未截断时的游标保留', () => {
  const items = Array.from({ length: 4 }, (_, index) => ({
    jobId: `a-${index}`,
    status: 'completed',
    resultPath: `/r/a-${index}.md`,
    output: 'x',
  }));
  const compact = compactBatchPayload(items, {
    maxItems: 2,
    failedItems: [
      {
        jobId: 'bad-1',
        status: 'failed',
        resultPath: '/r/bad-1.md',
        output: 'diagnostic',
      },
    ],
    nextCursor: 'c-next',
    nextLine: 7,
    truncated: false,
    ok: true,
  });
  assert.equal(compact.items.length, 2);
  assert.equal(compact.items[0].resultRef.jobId, 'a-0');
  assert.equal(compact.items[0].resultRef.resultPath, '/r/a-0.md');
  assert.equal(compact.failedItems.length, 1);
  assert.equal(compact.failedItems[0].resultRef.resultPath, '/r/bad-1.md');
  assert.equal(compact.failedItems[0].output, 'diagnostic');
  assert.equal(compact.truncated, true);
  assert.equal(compact.nextCursor, 'c-next');
  assert.equal(compact.nextLine, 7);
  assert.equal(compact.ok, true);

  const zero = compactBatchPayload({ items, failedItems: [], truncated: false }, { maxItems: 0 });
  assert.equal(zero.items.length, 0);
  assert.equal(zero.failedItems.length, 0);
  assert.equal(zero.truncated, true);
  assert.equal(zero.nextCursor, '0');
  assert.equal(zero.ok, true);

  const pass = compactBatchPayload(
    { items: items.slice(0, 2), failedItems: [], truncated: true, nextCursor: 'keep-me', nextLine: 5 },
    { maxItems: 10 },
  );
  assert.equal(pass.items.length, 2);
  assert.equal(pass.truncated, true);
  assert.equal(pass.nextCursor, 'keep-me');
  assert.equal(pass.nextLine, 5);
  assert.equal(pass.ok, true);
  assert.equal(
    pass.items.every((item) => item.resultRef.jobId && item.resultRef.resultPath),
    true,
  );
  assert.equal(Object.hasOwn(pass.items[0], 'output'), false);
});

test('C3: DSH 反向外派任务历史可筛选、可追溯结果引用并持久化', () => {
  const statePath = newStatePath('dispatch');
  const manager = new BridgeSessionManager({
    statePath,
    workspaceRoots: [WS_A, WS_B],
  });
  const resultDir = path.join(sandbox, 'results');
  fs.mkdirSync(resultDir, { recursive: true });

  const jobA1 = {
    jobId: 'job-a1',
    provider: 'codex',
    action: 'consult',
    status: 'running',
    progress: '50%',
    resultPath: null,
    callerSessionId: 'dsh-main',
    workspaceRoot: SUB_A_APP,
    createdAt: 1000,
    updatedAt: 2000,
    taskId: 'task-a1',
    requestId: 'req-a1',
  };
  const jobA2 = {
    jobId: 'job-a2',
    provider: 'AGY',
    action: 'review',
    status: 'completed',
    progress: 'done',
    resultPath: path.join(resultDir, 'job-a2.md'),
    callerSessionId: 'dsh-other',
    workspaceRoot: WS_A,
    createdAt: 1500,
    updatedAt: 3000,
  };
  const jobB1 = {
    jobId: 'job-b1',
    provider: 'codex',
    action: 'consult',
    status: 'failed',
    progress: 'boom',
    resultPath: path.join(resultDir, 'job-b1.md'),
    callerSessionId: 'dsh-main',
    workspaceRoot: SUB_B_API,
    createdAt: 1600,
    updatedAt: 2500,
  };
  const jobDsh = {
    jobId: 'job-dsh',
    provider: 'dsh',
    status: 'running',
    progress: 'local',
    callerSessionId: 'dsh-main',
    workspaceRoot: WS_A,
    updatedAt: 9000,
  };

  const jobRuntime = {
    listJobs() {
      return { ok: true, jobs: [jobA1, jobA2, jobB1, jobDsh] };
    },
  };
  const first = manager.syncDispatchHistory(jobRuntime);
  assert.equal(first.ok, true);
  assert.equal(first.received, 4);
  assert.equal(first.added, 3);
  assert.equal(first.ignored, 1);
  assert.equal(first.total, 3);

  const all = manager.listDispatchHistory();
  assert.deepEqual(all.map((job) => job.jobId), ['job-a2', 'job-b1', 'job-a1']);
  const a1 = all.find((job) => job.jobId === 'job-a1');
  assert.equal(a1.provider, 'codex');
  assert.equal(a1.status, 'running');
  assert.equal(a1.progress, '50%');
  assert.equal(a1.resultPath, null);
  assert.deepEqual(a1.resultRef, { jobId: 'job-a1', resultPath: null });
  assert.equal(a1.callerSessionId, 'dsh-main');
  assert.equal(normalizeSessionPath(a1.workspaceRoot), normalizeSessionPath(WS_A));
  assert.equal(normalizeSessionPath(a1.declaredWorkspaceRoot), normalizeSessionPath(SUB_A_APP));
  assert.equal(a1.updatedAt, 2000);
  assert.equal(a1.taskId, 'task-a1');
  assert.equal(a1.requestId, 'req-a1');

  const a2 = all.find((job) => job.jobId === 'job-a2');
  assert.equal(a2.provider, 'agy');
  assert.equal(a2.status, 'completed');
  assert.equal(a2.resultPath, path.join(resultDir, 'job-a2.md'));
  assert.equal(a2.resultRef.resultPath, a2.resultPath);

  assert.deepEqual(
    manager.listDispatchHistory({ workspaceRoot: WS_A }).map((job) => job.jobId),
    ['job-a2', 'job-a1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ workspaceRoot: WS_B }).map((job) => job.jobId),
    ['job-b1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ callerSessionId: 'dsh-main' }).map((job) => job.jobId),
    ['job-b1', 'job-a1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ status: 'running' }).map((job) => job.jobId),
    ['job-a1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ status: 'active' }).map((job) => job.jobId),
    ['job-a1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ status: 'terminal' }).map((job) => job.jobId),
    ['job-a2', 'job-b1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ status: 'failed' }).map((job) => job.jobId),
    ['job-b1'],
  );
  assert.deepEqual(
    manager
      .listDispatchHistory({ workspaceRoot: WS_A, callerSessionId: 'dsh-main', status: 'running' })
      .map((job) => job.jobId),
    ['job-a1'],
  );
  assert.deepEqual(
    manager.listDispatchHistory({ provider: 'codex' }).map((job) => job.jobId),
    ['job-b1', 'job-a1'],
  );

  const updatedJobA1 = {
    ...jobA1,
    status: 'completed',
    progress: '100%',
    resultPath: path.join(resultDir, 'job-a1.md'),
    updatedAt: 4000,
  };
  const second = manager.syncDispatchHistory([updatedJobA1]);
  assert.equal(second.added, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.unchanged, 0);
  assert.equal(second.total, 3);
  const afterUpdate = manager.listDispatchHistory();
  assert.equal(afterUpdate.length, 3);
  const a1Completed = afterUpdate.find((job) => job.jobId === 'job-a1');
  assert.equal(a1Completed.status, 'completed');
  assert.equal(a1Completed.resultPath, path.join(resultDir, 'job-a1.md'));
  assert.equal(a1Completed.resultRef.resultPath, path.join(resultDir, 'job-a1.md'));
  assert.equal(a1Completed.updatedAt, 4000);
  assert.equal(a1Completed.taskId, 'task-a1');

  const stale = manager.syncDispatchHistory([
    { jobId: 'job-a2', provider: 'agy', status: 'running', progress: 'old', updatedAt: 1200 },
  ]);
  assert.equal(stale.unchanged, 1);
  const a2AfterStale = manager.listDispatchHistory({ jobId: 'job-a2' })[0];
  assert.equal(a2AfterStale.status, 'completed');
  assert.equal(a2AfterStale.progress, 'done');
  assert.equal(a2AfterStale.updatedAt, 3000);

  assert.deepEqual(
    manager.getDispatchHistory({ workspaceRoot: WS_A }).map((job) => job.jobId),
    ['job-a1', 'job-a2'],
  );

  const stored = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(stored.version, 1);
  assert.equal(Object.keys(stored.dispatchHistory).length, 3);
  assert.equal(Object.hasOwn(stored.dispatchHistory, 'job-dsh'), false);

  const reopened = new BridgeSessionManager({
    statePath,
    workspaceRoots: [WS_A, WS_B],
  });
  const restored = reopened.listDispatchHistory();
  assert.equal(restored.length, 3);
  const restoredA1 = restored.find((job) => job.jobId === 'job-a1');
  assert.equal(restoredA1.status, 'completed');
  assert.equal(restoredA1.resultPath, path.join(resultDir, 'job-a1.md'));
  assert.equal(restoredA1.resultRef.resultPath, path.join(resultDir, 'job-a1.md'));
  assert.equal(restoredA1.callerSessionId, 'dsh-main');
  assert.equal(normalizeSessionPath(restoredA1.workspaceRoot), normalizeSessionPath(WS_A));
  assert.equal(normalizeSessionPath(restoredA1.declaredWorkspaceRoot), normalizeSessionPath(SUB_A_APP));
});
