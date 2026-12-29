/**
 * Wave P0-A1: unified WorkspacePolicy, D3 Codex trusted default, ExecEngine
 * empty-root rejection and BridgeStore explicit-only workspace registration.
 *
 * Every path is derived at runtime from os.tmpdir(); this file contains no
 * machine-specific absolute path literals.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  POLICY_CODES,
  POLICY_SCOPES,
  POLICY_VERSION,
  WorkspacePolicy,
  applyWorkspaceGrantMigration,
  auditWorkspaceGrants,
  isDevicePath,
  isPathWithinRoot,
  matchWorkspaceRoot,
  planWorkspaceGrantMigration,
  resolveCanonicalPath,
  resolveSessionIdReference,
} from '../dsh-plugin/lib/core/workspace-policy.mjs';
import { ExecEngine, runScopedExec } from '../dsh-plugin/lib/core/exec-engine.mjs';
import { BridgeStore } from '../dsh-plugin/lib/core/bridge-store.mjs';
import {
  IMPORT_CODEX_TRUSTED_ENV,
  isCodexTrustedImportEnabled,
  loadReadonlyWorkspaceRootRecords,
  loadReadonlyWorkspaceRoots,
  registerReadonlyWorkspaceRoot,
} from '../dsh-plugin/lib/core/readonly-roots.mjs';

/** @type {string[]} */
const sandboxes = [];

function canonical(target) {
  try {
    return typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function makeSandbox(prefix = 'dsh-p0a-') {
  const dir = canonical(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  sandboxes.push(dir);
  return dir;
}

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return canonical(dir);
}

function writeFile(file, content = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

/** @param {Record<string, string|undefined>} vars @param {() => any} fn */
function withEnv(vars, fn) {
  /** @type {Map<string, string|undefined>} */
  const previous = new Map();
  for (const [key, value] of Object.entries(vars)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function hostContext() {
  return { channel: 'host-trusted', verified: true };
}

function assertDenied(result, expectedCode) {
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(typeof result.code, 'string');
  assert.equal(typeof result.recoverable, 'boolean');
  if (expectedCode !== undefined) {
    const expected = Array.isArray(expectedCode) ? expectedCode : [expectedCode];
    assert.ok(
      expected.includes(result.code),
      `expected ${expected.join('|')}, got ${result.code} (${result.error || result.reason})`,
    );
  }
}

after(() => {
  for (const dir of sandboxes.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort test cleanup */
    }
  }
});

/* ------------------------------------------------------------------ *
 * 1. exact-first + longest legal ancestor + nested deny precedence
 * ------------------------------------------------------------------ */

test('WorkspacePolicy 精确优先、最长合法祖先匹配与嵌套拒绝优先', () => {
  const sandbox = makeSandbox();
  const ws = mkdirp(path.join(sandbox, 'project'));
  const sub = mkdirp(path.join(ws, 'sub'));
  const deep = mkdirp(path.join(sub, 'deep'));
  const fileRoot = writeFile(path.join(ws, 'root.txt'));
  const fileSub = writeFile(path.join(sub, 'sub.txt'));
  const fileDeep = writeFile(path.join(deep, 'deep.txt'));

  const policy = new WorkspacePolicy({ readonlyRoots: [ws, sub, deep] });
  const rRoot = policy.authorizePath({ permission: 'read', targetPath: fileRoot, cwd: ws });
  assert.equal(rRoot.ok, true);
  assert.equal(rRoot.matchedRoot, ws);
  assert.equal(rRoot.exact, false);

  const rSub = policy.authorizePath({ permission: 'read', targetPath: fileSub, cwd: sub });
  assert.equal(rSub.ok, true);
  assert.equal(rSub.matchedRoot, sub, 'longest legal ancestor must win over ws');

  const rDeep = policy.authorizePath({ permission: 'read', targetPath: fileDeep, cwd: deep });
  assert.equal(rDeep.ok, true);
  assert.equal(rDeep.matchedRoot, deep, 'deepest legal ancestor must win');
  assert.equal(rDeep.depth > rSub.depth, true);

  // Exact match is preferred (and reports exact=true).
  const rExact = policy.authorizePath({ permission: 'read', targetPath: sub, cwd: ws });
  assert.equal(rExact.ok, true);
  assert.equal(rExact.matchedRoot, sub);
  assert.equal(rExact.exact, true);

  // Non-existent sub-path backtracks to the nearest existing real parent.
  const ghost = path.join(deep, 'not-yet', 'file.txt');
  const rGhost = policy.authorizePath({ permission: 'read', targetPath: ghost, cwd: deep });
  assert.equal(rGhost.ok, true);
  assert.equal(rGhost.matchedRoot, deep);
  assert.equal(rGhost.canonicalPath, path.join(canonical(deep), 'not-yet', 'file.txt'));

  // Pure matcher follows the same longest-ancestor rule.
  const pure = matchWorkspaceRoot(fileSub, [ws, sub]);
  assert.equal(pure.ok, true);
  assert.equal(pure.matchedRoot, sub);
  assert.equal(isPathWithinRoot(fileDeep, ws), true);
  assert.equal(isPathWithinRoot(ws, sub), false);

  // Nested deny always wins, even over a deeper allow root.
  const deniedPolicy = new WorkspacePolicy({
    readonlyRoots: [ws, deep],
    deniedRoots: [sub],
  });
  const denied = deniedPolicy.authorizePath({ permission: 'read', targetPath: fileDeep, cwd: deep });
  assertDenied(denied, POLICY_CODES.NESTED_WORKSPACE_DENIED);
  assert.equal(denied.recoverable, false);

  const pureDenied = matchWorkspaceRoot(fileDeep, [ws, deep], { deniedRoots: [sub] });
  assertDenied(pureDenied, POLICY_CODES.NESTED_WORKSPACE_DENIED);
});

/* ------------------------------------------------------------------ *
 * 2. UNC / device / credential / symlink / cross-drive / consistency
 * ------------------------------------------------------------------ */

test('拦截 UNC、设备路径、凭据路径、symlink 逃逸与跨盘，并检查 cwd/workspaceRoot 一致性', () => {
  const sandbox = makeSandbox();
  const ws = mkdirp(path.join(sandbox, 'ws'));
  const outside = mkdirp(path.join(sandbox, 'outside'));
  const outsideSecret = writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE_SECRET\n');
  const normalFile = writeFile(path.join(ws, 'normal.txt'), 'OK\n');

  const policy = new WorkspacePolicy({ readonlyRoots: [ws] });

  // UNC
  const unc = policy.authorizePath({ permission: 'read', targetPath: '\\\\server\\share\\repo\\x.txt', cwd: ws });
  assertDenied(unc, POLICY_CODES.UNC_PATH_DENIED);
  assert.equal(unc.recoverable, false);

  // Device path (DOS device name segment)
  assert.equal(isDevicePath(path.join(ws, 'NUL')), true);
  const device = policy.authorizePath({ permission: 'read', targetPath: path.join(ws, 'NUL'), cwd: ws });
  assertDenied(device, POLICY_CODES.DEVICE_PATH_DENIED);
  assert.equal(device.recoverable, false);

  // Credential paths
  const dshFile = writeFile(path.join(ws, '.dsh', 'settings.json'), '{"token":"x"}\n');
  const codexAuth = writeFile(path.join(ws, '.codex', 'auth.json'), '{"token":"x"}\n');
  const envFile = writeFile(path.join(ws, '.env'), 'SECRET=1\n');
  const keyFile = writeFile(path.join(ws, 'id_rsa'), 'PRIVATE KEY\n');
  for (const target of [dshFile, codexAuth, envFile, keyFile]) {
    const denied = policy.authorizePath({ permission: 'read', targetPath: target, cwd: ws });
    assertDenied(denied, POLICY_CODES.CREDENTIAL_PATH_DENIED);
    assert.equal(denied.recoverable, false);
  }

  // Symlink / junction escape: target lives lexically inside ws but resolves outside.
  const linkPath = path.join(ws, 'escape-link');
  let linkCreated = false;
  try {
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    const linkedFile = path.join(linkPath, 'secret.txt');
    const escaped = policy.authorizePath({ permission: 'read', targetPath: linkedFile, cwd: ws });
    assertDenied(escaped, POLICY_CODES.SYMLINK_ESCAPE_DENIED);
    assert.equal(escaped.recoverable, false);

    const ghostThroughLink = policy.authorizePath({
      permission: 'read',
      targetPath: path.join(linkPath, 'missing.txt'),
      cwd: ws,
    });
    assertDenied(ghostThroughLink, POLICY_CODES.SYMLINK_ESCAPE_DENIED);

    // Direct canonicalization reflects the real outside target.
    const resolved = resolveCanonicalPath(linkedFile);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.canonicalPath, outsideSecret);
  }

  // Cross-drive (Windows only).
  if (process.platform === 'win32') {
    const currentDrive = (path.parse(ws).root[0] || 'C').toUpperCase();
    const otherDrive = ['Z', 'Y', 'Q', 'D', 'E'].find((letter) => letter !== currentDrive) ?? 'Z';
    const cross = policy.authorizePath({
      permission: 'read',
      targetPath: `${otherDrive}:/definitely-outside/file.txt`,
      cwd: ws,
    });
    assertDenied(cross, POLICY_CODES.CROSS_DRIVE_DENIED);
    assert.equal(cross.recoverable, true);
  }

  // cwd / workspaceRoot consistency.
  const sub = mkdirp(path.join(ws, 'sub'));
  const subFile = writeFile(path.join(sub, 'a.txt'), 'A\n');
  const mismatch = policy.authorizePath({
    permission: 'read',
    targetPath: subFile,
    cwd: ws,
    workspaceRoot: sub,
  });
  assertDenied(mismatch, POLICY_CODES.WORKSPACE_SCOPE_MISMATCH);
  const outsideRoot = policy.authorizePath({
    permission: 'read',
    targetPath: normalFile,
    cwd: outside,
    workspaceRoot: outside,
  });
  assertDenied(outsideRoot, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);
  const consistent = policy.authorizePath({
    permission: 'read',
    targetPath: subFile,
    cwd: sub,
    workspaceRoot: ws,
  });
  assert.equal(consistent.ok, true);

  // readonly root never implies exec.
  const execDenied = policy.authorizePath({
    permission: 'exec',
    targetPath: normalFile,
    cwd: ws,
  });
  assertDenied(execDenied, POLICY_CODES.WORKSPACE_UNREGISTERED);
  assert.equal(execDenied.recoverable, true);
});

/* ------------------------------------------------------------------ *
 * 3. D1 UserIntentSessionGrant
 * ------------------------------------------------------------------ */

test('D1 UserIntentSessionGrant：UUID/>=8 位唯一前缀、身份绑定、不污染 execRoots', () => {
  const sandbox = makeSandbox();
  const wsA = mkdirp(path.join(sandbox, 'ws-a'));
  const wsB = mkdirp(path.join(sandbox, 'ws-b'));
  const fileB = writeFile(path.join(wsB, 'dialogue.txt'), 'B\n');
  const uuid1 = '11111111-2222-3333-4444-555555555555';
  const uuid2 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ambiguousA = '12345678-1111-4111-8111-111111111111';
  const ambiguousB = '12345678-2222-4222-8222-222222222222';
  const candidates = [uuid1, uuid2, ambiguousA, ambiguousB];

  // Full UUID / >=8-char unique prefix / ambiguity / short prefix.
  const full = resolveSessionIdReference(uuid1, candidates);
  assert.equal(full.ok, true);
  assert.equal(full.matchedBy, 'full-uuid');
  const prefix = resolveSessionIdReference('11111111', candidates);
  assert.equal(prefix.ok, true);
  assert.equal(prefix.sessionId, uuid1);
  assert.equal(prefix.matchedBy, 'prefix');
  assertDenied(resolveSessionIdReference('1111111', candidates), POLICY_CODES.SESSION_ID_PREFIX_INVALID);
  assertDenied(resolveSessionIdReference('12345678', candidates), POLICY_CODES.SESSION_ID_AMBIGUOUS);
  assertDenied(resolveSessionIdReference('99999999', candidates), POLICY_CODES.SESSION_ID_NOT_FOUND);

  const policy = new WorkspacePolicy({ execRoots: [wsA], readonlyRoots: [wsA] });
  const before = policy.snapshot();
  assert.deepEqual(before.execRoots, [wsA]);

  const caller = { bootId: policy.bootId, clientId: 'codex', callerSessionId: 'caller-session-1' };
  const issued = policy.issueUserIntentSessionGrant({
    bootId: policy.bootId,
    clientId: 'codex',
    callerSessionId: 'caller-session-1',
    targetSessionId: uuid1,
    scope: POLICY_SCOPES.DIALOGUE_SESSION_ONLY,
    ttlMs: 60_000,
  });
  assert.equal(issued.ok, true);
  assert.equal(issued.grant.bootId, policy.bootId);
  assert.equal(issued.grant.clientId, 'codex');
  assert.equal(issued.grant.callerSessionId, 'caller-session-1');
  assert.equal(issued.grant.targetSessionId, uuid1);
  assert.equal(issued.grant.scope, POLICY_SCOPES.DIALOGUE_SESSION_ONLY);
  assert.equal(issued.grant.policyVersion, POLICY_VERSION);
  assert.equal(issued.grant.expiresAt > Date.now(), true);

  // Prefix-based issuance resolves to the unique target session.
  const prefixIssued = policy.issueUserIntentSessionGrant({
    bootId: policy.bootId,
    clientId: 'agy',
    callerSessionId: 'caller-session-2',
    requestedTarget: 'aaaaaaaa',
    candidates,
  });
  assert.equal(prefixIssued.ok, true);
  assert.equal(prefixIssued.grant.targetSessionId, uuid2);
  assertDenied(
    policy.issueUserIntentSessionGrant({
      bootId: policy.bootId,
      clientId: 'agy',
      callerSessionId: 'caller-session-2',
      requestedTarget: '12345678',
      candidates,
    }),
    POLICY_CODES.SESSION_ID_AMBIGUOUS,
  );
  // A grant can only be dialogue-session-only; no scope upgrading.
  assertDenied(
    policy.issueUserIntentSessionGrant({
      bootId: policy.bootId,
      clientId: 'agy',
      callerSessionId: 'caller-session-2',
      targetSessionId: uuid1,
      scope: 'workspace-exec',
    }),
    POLICY_CODES.GRANT_SCOPE_DENIED,
  );

  // D1 must not write execRoots / readonlyRoots / dialogueRoots.
  const afterGrant = policy.snapshot();
  assert.deepEqual(afterGrant.execRoots, before.execRoots);
  assert.deepEqual(afterGrant.readonlyRoots, before.readonlyRoots);
  assert.deepEqual(afterGrant.dialogueRoots, []);
  assert.equal(afterGrant.userIntentGrants, 2);

  // Authorizing the named session grants only dialogue/evidence views.
  const auth = policy.authorizeUserIntentSession({ caller, targetSessionId: uuid1, view: 'dialogue' });
  assert.equal(auth.ok, true);
  assert.equal(auth.permission, 'dialogue');
  assert.equal(auth.scope, POLICY_SCOPES.DIALOGUE_SESSION_ONLY);
  assert.equal(auth.view, 'dialogue');
  assert.equal(auth.canReadFiles, false);
  assert.equal(auth.canExec, false);
  const evidence = policy.authorizeUserIntentSession({ caller, targetSessionId: uuid1, view: 'evidence' });
  assert.equal(evidence.ok, true);
  assert.equal(evidence.view, 'evidence');
  assertDenied(
    policy.authorizeUserIntentSession({ caller, targetSessionId: uuid1, view: 'read' }),
    POLICY_CODES.GRANT_SCOPE_DENIED,
  );
  // Same caller naming another session must not inherit access.
  assertDenied(
    policy.authorizeUserIntentSession({ caller, targetSessionId: uuid2 }),
    POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
  );
  // Different client / caller session / boot are rejected.
  assertDenied(
    policy.authorizeUserIntentSession({
      caller: { ...caller, clientId: 'agy' },
      targetSessionId: uuid1,
    }),
    POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
  );
  assertDenied(
    policy.authorizeUserIntentSession({
      caller: { ...caller, callerSessionId: 'someone-else' },
      targetSessionId: uuid1,
    }),
    POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
  );
  assertDenied(
    policy.authorizeUserIntentSession({
      caller: { ...caller, bootId: '00000000-0000-0000-0000-000000000000' },
      targetSessionId: uuid1,
    }),
    POLICY_CODES.GRANT_SCOPE_DENIED,
  );

  // D1 never grants file Read or Exec on wsB (unregistered workspace).
  assertDenied(
    policy.authorizePath({
      permission: 'read',
      targetPath: fileB,
      cwd: wsB,
      caller,
    }),
    POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  );
  assertDenied(
    policy.authorizePath({
      permission: 'exec',
      targetPath: fileB,
      cwd: wsB,
      caller,
    }),
    POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  );

  // BridgeStore.createSession never registers wsB either, and the grant flow
  // never invokes store.registerWorkspace.
  const store = new BridgeStore();
  let registerCalls = 0;
  const originalRegister = store.registerWorkspace.bind(store);
  store.registerWorkspace = (...args) => {
    registerCalls += 1;
    return originalRegister(...args);
  };
  const created = store.createSession({ workspaceRoot: wsB, clientId: 'codex', threadOrConvId: 'conv-d1' });
  assert.equal(created.ok, true);
  assert.equal(registerCalls, 0);
  assert.equal(store.hasWorkspace(wsB), false);
  assert.deepEqual(store.listWorkspaces(), []);
  const reissued = policy.issueUserIntentSessionGrant({
    bootId: policy.bootId,
    clientId: 'codex',
    callerSessionId: 'caller-session-1',
    targetSessionId: uuid1,
  });
  assert.equal(reissued.ok, true);
  assert.equal(registerCalls, 0);
  assert.equal(store.hasWorkspace(wsB), false);

  // Expiry and revocation.
  assertDenied(
    policy.authorizeUserIntentSession({
      caller,
      targetSessionId: uuid1,
      nowMs: reissued.grant.expiresAt + 1,
    }),
    POLICY_CODES.GRANT_EXPIRED,
  );
  assert.equal(policy.revokeUserIntentSessionGrant(issued.grant.grantId), true);
  assert.equal(policy.revokeUserIntentSessionGrant(reissued.grant.grantId), true);
  assertDenied(
    policy.authorizeUserIntentSession({ caller, targetSessionId: uuid1 }),
    POLICY_CODES.USER_INTENT_GRANT_REQUIRED,
  );
});

/* ------------------------------------------------------------------ *
 * 4. D4 sibling slug isolation + challengeId host-only confirmation
 * ------------------------------------------------------------------ */

test('D4 兄弟 slug 隔离：SessionReadLease 仅当前会话专属 slug，不泄漏父目录或兄弟目录', () => {
  const sandbox = makeSandbox();
  const docs = mkdirp(path.join(sandbox, 'Documents'));
  const codexBase = mkdirp(path.join(docs, 'Codex'));
  const dateDir = mkdirp(path.join(codexBase, '2026-12-28'));
  const slugA = mkdirp(path.join(dateDir, 'slug-a'));
  const slugB = mkdirp(path.join(dateDir, 'slug-b'));
  const fileA = writeFile(path.join(slugA, 'task.txt'), 'A\n');
  const fileB = writeFile(path.join(slugB, 'task.txt'), 'B\n');
  const sessionsBase = codexBase;
  const siblingSlugRoots = [slugA, slugB];

  const policy = new WorkspacePolicy();
  const callerA = { bootId: policy.bootId, clientId: 'codex', callerSessionId: 'session-a' };
  const callerB = { bootId: policy.bootId, clientId: 'codex', callerSessionId: 'session-b' };

  // Parent directories can never be leased.
  assertDenied(
    policy.validateSlugLeaseRoot(codexBase, { slug: 'Codex', sessionsBase, siblingSlugRoots }),
    POLICY_CODES.SLUG_LEASE_SCOPE_DENIED,
  );
  assertDenied(
    policy.validateSlugLeaseRoot(dateDir, { sessionsBase, siblingSlugRoots }),
    POLICY_CODES.SLUG_LEASE_SCOPE_DENIED,
  );
  assertDenied(
    policy.issueSessionReadLease({
      ...callerA,
      workspaceRoot: slugA,
      slug: 'slug-b',
      hostContext: hostContext(),
    }),
    POLICY_CODES.SLUG_LEASE_SCOPE_DENIED,
  );
  // Read lease requires a verified trusted-host session identity.
  assertDenied(
    policy.issueSessionReadLease({
      ...callerA,
      workspaceRoot: slugA,
      slug: 'slug-a',
      hostContext: { channel: 'model', verified: true },
    }),
    POLICY_CODES.LEASE_SCOPE_DENIED,
  );
  assertDenied(
    policy.issueSessionReadLease({
      ...callerA,
      workspaceRoot: slugA,
      slug: 'slug-a',
    }),
    POLICY_CODES.LEASE_SCOPE_DENIED,
  );

  const readLease = policy.issueSessionReadLease({
    ...callerA,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
    scope: POLICY_SCOPES.SESSION_READ,
    ttlMs: 60_000,
    hostContext: hostContext(),
  });
  assert.equal(readLease.ok, true);
  const lease = readLease.lease;
  assert.equal(lease.bootId, policy.bootId);
  assert.equal(lease.clientId, 'codex');
  assert.equal(lease.callerSessionId, 'session-a');
  assert.equal(lease.workspaceRoot, slugA);
  assert.equal(lease.scope, POLICY_SCOPES.SESSION_READ);
  assert.equal(lease.policyVersion, POLICY_VERSION);
  assert.equal(typeof lease.leaseId, 'string');
  assert.ok(lease.leaseId.length > 8);
  assert.equal(lease.expiresAt > Date.now(), true);
  // Memory lease never pollutes persistent roots.
  assert.deepEqual(policy.listExecRoots(), []);
  assert.deepEqual(policy.listReadonlyRoots(), []);

  // Own slug is readable; sibling slug and parents are denied.
  const own = policy.authorizePath({ permission: 'read', targetPath: fileA, cwd: slugA, caller: callerA });
  assert.equal(own.ok, true);
  assert.equal(own.matchedKind, 'read-lease');
  assert.equal(own.workspaceRoot, slugA);

  for (const [target, cwd] of [
    [fileB, slugA],
    [slugB, slugA],
    [slugB, slugB],
    [codexBase, slugA],
    [dateDir, slugA],
    [docs, slugA],
  ]) {
    const denied = policy.authorizePath({ permission: 'read', targetPath: target, cwd, caller: callerA });
    assertDenied(denied, [POLICY_CODES.PATH_OUTSIDE_WORKSPACE, POLICY_CODES.WORKSPACE_UNREGISTERED]);
  }
  // Sibling's caller cannot borrow session-a's lease.
  assertDenied(
    policy.authorizePath({ permission: 'read', targetPath: fileA, cwd: slugA, caller: callerB }),
    POLICY_CODES.WORKSPACE_UNREGISTERED,
  );
  // Read lease never grants exec.
  assertDenied(
    policy.authorizePath({ permission: 'exec', targetPath: fileA, cwd: slugA, caller: callerA }),
    POLICY_CODES.WORKSPACE_UNREGISTERED,
  );
  assertDenied(
    policy.authorizeLease({ leaseId: lease.leaseId, permission: 'exec', targetPath: fileA, caller: callerA }),
    POLICY_CODES.LEASE_SCOPE_DENIED,
  );
  assertDenied(
    policy.authorizeLease({ leaseId: lease.leaseId, permission: 'read', targetPath: fileB, caller: callerA }),
    POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  );
  // Expired lease no longer authorizes.
  assertDenied(
    policy.authorizeLease({
      leaseId: lease.leaseId,
      permission: 'read',
      targetPath: fileA,
      caller: callerA,
      nowMs: lease.expiresAt + 1,
    }),
    POLICY_CODES.LEASE_EXPIRED,
  );
});

test('D4 SessionExecLease：challengeId 不可由模型自签兑换，需可信宿主通道原子确认', () => {
  const sandbox = makeSandbox();
  const docs = mkdirp(path.join(sandbox, 'Documents'));
  const codexBase = mkdirp(path.join(docs, 'Codex'));
  const dateDir = mkdirp(path.join(codexBase, '2026-12-28'));
  const slugA = mkdirp(path.join(dateDir, 'slug-a'));
  const slugB = mkdirp(path.join(dateDir, 'slug-b'));
  const fileA = writeFile(path.join(slugA, 'task.txt'), 'A\n');
  const fileB = writeFile(path.join(slugB, 'task.txt'), 'B\n');
  const sessionsBase = codexBase;
  const siblingSlugRoots = [slugA, slugB];

  const policy = new WorkspacePolicy();
  const callerA = { bootId: policy.bootId, clientId: 'codex', callerSessionId: 'session-a' };
  const callerB = { bootId: policy.bootId, clientId: 'codex', callerSessionId: 'session-b' };

  const challenge = policy.issueChallenge({
    ...callerA,
    permission: 'exec',
    scope: POLICY_SCOPES.SESSION_EXEC,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
    ttlMs: 60_000,
    meta: { tool: 'dsh_exec' },
  });
  assert.equal(challenge.ok, true);
  assert.equal(challenge.requiresHostConfirmation, true);
  assert.equal('confirmationId' in challenge, false, 'challengeIssuance must not hand out a redeemable token');
  assert.equal('token' in challenge, false);
  assert.equal('secret' in challenge, false);

  // Model/self channel cannot confirm; attempt does not consume the challenge.
  assertDenied(
    policy.confirmChallenge(challenge.challengeId, { channel: 'model', verified: true, decision: 'allow' }),
    POLICY_CODES.CHALLENGE_UNTRUSTED_CHANNEL,
  );
  assertDenied(
    policy.confirmChallenge(challenge.challengeId, { channel: 'http', verified: true, decision: 'allow' }),
    POLICY_CODES.CHALLENGE_UNTRUSTED_CHANNEL,
  );
  // challengeId alone cannot be redeemed for an exec lease.
  assertDenied(
    policy.issueSessionExecLease({
      ...callerA,
      challengeId: challenge.challengeId,
      workspaceRoot: slugA,
    }),
    POLICY_CODES.LEASE_CONFIRMATION_REQUIRED,
  );

  // Trusted host confirms once; replay is rejected atomically.
  const confirmed = policy.confirmChallenge(challenge.challengeId, {
    ...hostContext(),
    decision: 'allow',
    actor: 'user',
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.decision, 'allow');
  assert.equal(typeof confirmed.confirmationId, 'string');
  assertDenied(
    policy.confirmChallenge(challenge.challengeId, {
      ...hostContext(),
      decision: 'allow',
      actor: 'user',
    }),
    POLICY_CODES.CHALLENGE_ALREADY_CONSUMED,
  );

  // Confirmation is bound to identity; another session cannot redeem it.
  assertDenied(
    policy.issueSessionExecLease({
      ...callerB,
      confirmationId: confirmed.confirmationId,
      workspaceRoot: slugA,
      slug: 'slug-a',
      sessionsBase,
      siblingSlugRoots,
    }),
    POLICY_CODES.LEASE_IDENTITY_MISMATCH,
  );

  const issued = policy.issueSessionExecLease({
    ...callerA,
    confirmationId: confirmed.confirmationId,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
    scope: POLICY_SCOPES.SESSION_EXEC,
    ttlMs: 60_000,
  });
  assert.equal(issued.ok, true);
  const lease = issued.lease;
  for (const field of [
    'bootId',
    'clientId',
    'callerSessionId',
    'workspaceRoot',
    'scope',
    'expiresAt',
    'policyVersion',
    'leaseId',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(lease, field), true, `lease must bind ${field}`);
  }
  assert.equal(lease.bootId, policy.bootId);
  assert.equal(lease.clientId, 'codex');
  assert.equal(lease.callerSessionId, 'session-a');
  assert.equal(lease.workspaceRoot, slugA);
  assert.equal(lease.scope, POLICY_SCOPES.SESSION_EXEC);
  assert.equal(lease.policyVersion, POLICY_VERSION);
  assert.equal(typeof lease.leaseId, 'string');
  assert.equal(lease.expiresAt > Date.now(), true);

  // Host confirmation is single-use.
  assertDenied(
    policy.issueSessionExecLease({
      ...callerA,
      confirmationId: confirmed.confirmationId,
      workspaceRoot: slugA,
    }),
    POLICY_CODES.CONFIRMATION_ALREADY_CONSUMED,
  );

  // Exec lease authorizes own slug (exec + derived read), never sibling/parent.
  const execOk = policy.authorizePath({ permission: 'exec', targetPath: fileA, cwd: slugA, caller: callerA });
  assert.equal(execOk.ok, true);
  assert.equal(execOk.matchedKind, 'exec-lease');
  const readOk = policy.authorizePath({ permission: 'read', targetPath: fileA, cwd: slugA, caller: callerA });
  assert.equal(readOk.ok, true);
  assert.equal(readOk.matchedKind, 'exec-lease');
  assertDenied(
    policy.authorizePath({ permission: 'exec', targetPath: fileB, cwd: slugA, caller: callerA }),
    POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  );
  assertDenied(
    policy.authorizePath({ permission: 'exec', targetPath: codexBase, cwd: slugA, caller: callerA }),
    POLICY_CODES.PATH_OUTSIDE_WORKSPACE,
  );
  assertDenied(
    policy.authorizePath({ permission: 'exec', targetPath: fileA, cwd: slugA, caller: callerB }),
    POLICY_CODES.WORKSPACE_UNREGISTERED,
  );

  // Lease is bound to boot/policy expiry; revoke immediately stops access.
  assertDenied(
    policy.authorizeLease({
      leaseId: lease.leaseId,
      permission: 'exec',
      targetPath: fileA,
      caller: callerA,
      nowMs: lease.expiresAt + 1,
    }),
    POLICY_CODES.LEASE_EXPIRED,
  );

  // Host denial yields no confirmationId and cannot be redeemed.
  const deniedChallenge = policy.issueChallenge({
    ...callerA,
    permission: 'exec',
    scope: POLICY_SCOPES.SESSION_EXEC,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
  });
  assert.equal(deniedChallenge.ok, true);
  const denied = policy.confirmChallenge(deniedChallenge.challengeId, {
    ...hostContext(),
    decision: 'deny',
    actor: 'user',
  });
  assert.equal(denied.ok, true);
  assert.equal(denied.decision, 'deny');
  assert.equal('confirmationId' in denied, false);
  assertDenied(
    policy.issueSessionExecLease({ ...callerA, challengeId: deniedChallenge.challengeId }),
    POLICY_CODES.LEASE_CONFIRMATION_REQUIRED,
  );

  // Fresh lease revocation.
  const secondChallenge = policy.issueChallenge({
    ...callerA,
    permission: 'exec',
    scope: POLICY_SCOPES.SESSION_EXEC,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
  });
  const secondConfirm = policy.confirmChallenge(secondChallenge.challengeId, {
    ...hostContext(),
    decision: 'allow',
  });
  const secondLease = policy.issueSessionExecLease({
    ...callerA,
    confirmationId: secondConfirm.confirmationId,
    workspaceRoot: slugA,
    slug: 'slug-a',
    sessionsBase,
    siblingSlugRoots,
  });
  assert.equal(secondLease.ok, true);
  assert.equal(
    policy.authorizePath({ permission: 'exec', targetPath: fileA, cwd: slugA, caller: callerA }).ok,
    true,
  );
  assert.equal(policy.revokeLease(secondLease.lease.leaseId), true);
  assertDenied(
    policy.authorizePath({ permission: 'exec', targetPath: fileA, cwd: slugA, caller: callerA }),
    POLICY_CODES.WORKSPACE_UNREGISTERED,
  );
});

/* ------------------------------------------------------------------ *
 * 5. D3 Codex trusted import default ON + env off + never exec
 * ------------------------------------------------------------------ */

test('D3 importCodexTrusted 默认开启、环境变量关闭，且导入根永不升为 execRoots', () => {
  const sandbox = makeSandbox();
  const fakeHome = mkdirp(path.join(sandbox, 'home'));
  const codexDir = mkdirp(path.join(fakeHome, '.codex'));
  const trustedRoot = mkdirp(path.join(sandbox, 'codex-trusted'));
  const untrustedRoot = mkdirp(path.join(sandbox, 'codex-untrusted'));
  const trustedFile = writeFile(path.join(trustedRoot, 'notes.txt'), 'TRUSTED_OK\n');
  const configFile = writeFile(
    path.join(codexDir, 'config.toml'),
    [
      `[projects.'${trustedRoot}']`,
      'trust_level = "trusted"',
      '',
      `[projects.'${untrustedRoot}']`,
      'trust_level = "untrusted"',
      '',
    ].join('\n'),
  );
  const file = path.join(sandbox, 'state', 'readonly-workspaces.json');

  // Default ON with env unset and no explicit option.
  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: undefined }, () => {
    assert.equal(isCodexTrustedImportEnabled(), true);
    const records = loadReadonlyWorkspaceRootRecords({
      file,
      homeDir: fakeHome,
      codexConfigFile: configFile,
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].canonicalRoot, trustedRoot);
    assert.equal(records[0].source, 'codex-trusted');
    assert.equal(records[0].scope, 'readonly');
    const roots = loadReadonlyWorkspaceRoots({ file, homeDir: fakeHome, codexConfigFile: configFile });
    assert.deepEqual(roots, [trustedRoot]);
    assert.equal(roots.includes(canonical(untrustedRoot)), false);

    // Explicit boolean override disables import.
    assert.equal(isCodexTrustedImportEnabled({ importCodexTrusted: false }), false);
    assert.deepEqual(
      loadReadonlyWorkspaceRoots({
        file,
        homeDir: fakeHome,
        codexConfigFile: configFile,
        importCodexTrusted: false,
      }),
      [],
    );
  });

  // Environment off variants.
  for (const value of ['off', '0', 'false', 'no', 'OFF', 'False']) {
    withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: value }, () => {
      assert.equal(isCodexTrustedImportEnabled(), false, `env ${value} must disable import`);
      assert.deepEqual(
        loadReadonlyWorkspaceRootRecords({ file, homeDir: fakeHome, codexConfigFile: configFile }),
        [],
      );
    });
  }

  // Explicit enable still works.
  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: '1' }, () => {
    assert.equal(isCodexTrustedImportEnabled(), true);
    assert.equal(
      loadReadonlyWorkspaceRoots({ file, homeDir: fakeHome, codexConfigFile: configFile }).includes(trustedRoot),
      true,
    );
  });

  // Imported trusted roots feed readonlyRoots only — never execRoots.
  const imported = loadReadonlyWorkspaceRoots({
    file,
    homeDir: fakeHome,
    codexConfigFile: configFile,
    importCodexTrusted: true,
  });
  const policy = new WorkspacePolicy({ execRoots: [], readonlyRoots: imported });
  assert.deepEqual(policy.listExecRoots(), []);
  const read = policy.authorizePath({ permission: 'read', targetPath: trustedFile, cwd: trustedRoot });
  assert.equal(read.ok, true);
  assert.equal(read.matchedKind, 'readonly');
  const exec = policy.authorizePath({ permission: 'exec', targetPath: trustedFile, cwd: trustedRoot });
  assertDenied(exec, POLICY_CODES.WORKSPACE_UNREGISTERED);

  // Persisted read-only registration also stays out of any exec registry.
  withEnv({ [IMPORT_CODEX_TRUSTED_ENV]: undefined }, () => {
    const registered = registerReadonlyWorkspaceRoot(trustedRoot, { file, source: 'manual' });
    assert.equal(registered.ok, true);
    assert.equal(policy.listExecRoots().includes(trustedRoot), false);
  });
});

/* ------------------------------------------------------------------ *
 * 6. ExecEngine: empty roots / outside root rejection
 * ------------------------------------------------------------------ */

test('ExecEngine 空根与越界拒绝：不再回退 request.cwd / workspaceRoot / process.cwd()', async () => {
  const sandbox = makeSandbox();
  const allowed = mkdirp(path.join(sandbox, 'allowed'));
  const outside = mkdirp(path.join(sandbox, 'outside'));
  const allowedSub = mkdirp(path.join(allowed, 'sub'));

  const emptyEngine = new ExecEngine({ allowedWorkspaces: [] });
  const empty = await emptyEngine.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: allowed,
  });
  assertDenied(empty, POLICY_CODES.WORKSPACE_UNREGISTERED);
  assert.equal(empty.httpStatus, 403);
  assert.equal(empty.recoverable, true);

  // Request-provided cwd/workspaceRoot must never self-authorize an empty engine.
  const noRoots = new ExecEngine();
  const selfAuthorized = await noRoots.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: allowed,
    workspaceRoot: allowed,
  });
  assertDenied(selfAuthorized, POLICY_CODES.WORKSPACE_UNREGISTERED);
  assert.equal(selfAuthorized.recoverable, true);

  // Empty roots on async path is also rejected before submitting a job.
  const asyncEmpty = await noRoots.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: allowed,
    workspaceRoot: allowed,
    async: true,
  });
  assertDenied(asyncEmpty, POLICY_CODES.WORKSPACE_UNREGISTERED);
  assert.equal(asyncEmpty.recoverable, true);

  // Allowed root exists, but target cwd / workspaceRoot is outside it.
  const engine = new ExecEngine({ allowedWorkspaces: [allowed] });
  const outsideCwd = await engine.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: outside,
  });
  assertDenied(outsideCwd, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);
  assert.equal(outsideCwd.httpStatus, 403);
  assert.equal(outsideCwd.recoverable, true);

  const outsideWorkspaceRoot = await engine.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: allowed,
    workspaceRoot: outside,
  });
  assertDenied(outsideWorkspaceRoot, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);
  assert.equal(outsideWorkspaceRoot.recoverable, true);

  // Both cwd and workspaceRoot allowed, but inconsistent (cwd outside workspaceRoot).
  const nestedEngine = new ExecEngine({ allowedWorkspaces: [allowed, allowedSub] });
  const inconsistent = await nestedEngine.exec({
    command: process.execPath,
    args: ['--version'],
    cwd: allowed,
    workspaceRoot: allowedSub,
  });
  assertDenied(inconsistent, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);
  assert.equal(inconsistent.recoverable, true);

  // Cross-drive rejection (Windows only).
  if (process.platform === 'win32') {
    const currentDrive = (path.parse(allowed).root[0] || 'C').toUpperCase();
    const otherDrive = ['Z', 'Y', 'Q', 'D', 'E'].find((letter) => letter !== currentDrive) ?? 'Z';
    const cross = await engine.exec({
      command: process.execPath,
      args: ['--version'],
      cwd: `${otherDrive}:/`,
    });
    assertDenied(cross, POLICY_CODES.CROSS_DRIVE_DENIED);
    assert.equal(cross.httpStatus, 403);
    assert.equal(cross.recoverable, true);
  }

  // Sanity: an explicitly registered root passes root/cwd validation and only
  // fails later on the missing script (no spawn is needed in the test sandbox).
  const missing = await runScopedExec({
    allowedWorkspaces: [allowed],
    file: path.join(allowed, 'missing.mjs'),
    cwd: allowed,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'EXEC_BAD_REQUEST');
});

/* ------------------------------------------------------------------ *
 * 7. BridgeStore: createSession never implicitly registers workspaces
 * ------------------------------------------------------------------ */

test('BridgeStore createSession 不隐式注册工作区，显式 registerWorkspace 记录 source 与分域视图', () => {
  const sandbox = makeSandbox();
  const ws = mkdirp(path.join(sandbox, 'ws'));
  const dialogueDir = mkdirp(path.join(sandbox, 'dialogue'));
  const readonlyDir = mkdirp(path.join(sandbox, 'readonly'));
  const autoDir = mkdirp(path.join(sandbox, 'auto'));

  const store = new BridgeStore();
  const created = store.createSession({
    workspaceRoot: ws,
    clientId: 'agy',
    threadOrConvId: 'conv-1',
  });
  assert.equal(created.ok, true);
  assert.equal(store.hasWorkspace(ws), false, 'createSession must not register an exec workspace');
  assert.deepEqual(store.listWorkspaces(), []);
  assert.deepEqual(store.listExecRoots(), []);
  assert.equal(store.listWorkspaceGrants().length, 0);

  // Explicit registration with provenance metadata.
  const registered = store.registerWorkspace(ws, { source: 'user-explicit' });
  assert.equal(registered, ws);
  assert.equal(store.hasWorkspace(ws), true);
  assert.deepEqual(store.listWorkspaces(), [ws]);
  assert.deepEqual(store.listExecRoots(), [ws]);
  const grant = store.getWorkspaceGrant(ws);
  assert.equal(grant.source, 'user-explicit');
  assert.equal(grant.scope, 'exec');
  assert.equal(typeof grant.grantedAt, 'string');

  // Separate views: dialogue / readonly roots never land in exec roots.
  assert.equal(store.registerDialogueRoot(dialogueDir).length > 0, true);
  assert.equal(store.registerReadonlyRoot(readonlyDir, { source: 'user-explicit' }).length > 0, true);
  assert.equal(store.hasWorkspace(dialogueDir), false);
  assert.equal(store.hasWorkspace(readonlyDir), false);
  assert.deepEqual(store.listDialogueRoots(), [dialogueDir]);
  assert.deepEqual(store.listReadonlyRoots(), [readonlyDir]);
  assert.equal(store.getWorkspaceGrant(dialogueDir).source, 'dialogue-only');
  assert.equal(store.getWorkspaceGrant(readonlyDir).scope, 'readonly');

  // registerWorkspace with dialogue-only / scope routing cannot sneak into exec.
  store.registerWorkspace(autoDir, { source: 'dialogue-only' });
  assert.equal(store.hasWorkspace(autoDir), false);
  assert.equal(store.listDialogueRoots().includes(autoDir), true);
  store.registerWorkspace(autoDir, { scope: 'readonly' });
  assert.equal(store.hasWorkspace(autoDir), false);
  assert.equal(store.listReadonlyRoots().includes(autoDir), true);

  // Constructor allowedWorkspaces remains an explicit host registration.
  const hostDir = mkdirp(path.join(sandbox, 'host'));
  const explicitStore = new BridgeStore({ allowedWorkspaces: [hostDir] });
  assert.equal(explicitStore.hasWorkspace(hostDir), true);
  assert.equal(explicitStore.getWorkspaceGrant(hostDir).source, 'host');

  // dispose clears every view.
  store.dispose();
  assert.deepEqual(store.listWorkspaces(), []);
  assert.deepEqual(store.listDialogueRoots(), []);
  assert.deepEqual(store.listReadonlyRoots(), []);
  assert.equal(store.getWorkspaceGrant(ws), null);

  // Legacy grant audit + safe migration helper.
  const legacyRecord = { root: path.join(sandbox, 'legacy'), origin: 'project-marker' };
  const anonymousRecord = { root: path.join(sandbox, 'anonymous') };
  const records = [
    { root: ws, source: 'host' },
    { root: autoDir, source: 'user-explicit' },
    legacyRecord,
    anonymousRecord,
    { root: dialogueDir, source: 'dialogue-only' },
  ];
  const audit = auditWorkspaceGrants(records);
  assert.equal(audit.items[0].source, 'host');
  assert.equal(audit.items[0].execEligible, true);
  assert.equal(audit.items[2].source, 'legacy-migrated');
  assert.equal(audit.items[2].execEligible, false);
  assert.equal(audit.items[2].requiresReview, true);
  assert.equal(audit.items[3].source, 'legacy-migrated');
  assert.equal(audit.items[4].source, 'dialogue-only');
  assert.equal(audit.items[4].execEligible, false);

  const plan = planWorkspaceGrantMigration(records);
  assert.deepEqual(
    plan.exec.map((entry) => path.resolve(entry.root)).sort(),
    [ws, autoDir].map((entry) => path.resolve(entry)).sort(),
  );
  assert.equal(plan.exec.every((entry) => entry.source === 'host' || entry.source === 'user-explicit'), true);
  assert.deepEqual(plan.dialogue.map((entry) => entry.root), [dialogueDir]);
  assert.deepEqual(
    plan.quarantined.map((entry) => entry.root).sort(),
    [legacyRecord.root, anonymousRecord.root].sort(),
  );
  assert.equal(
    plan.exec.some((entry) => entry.root === legacyRecord.root || entry.root === dialogueDir),
    false,
    'legacy/implicit and dialogue-only grants must never auto-migrate to exec roots',
  );

  const migrationStore = new BridgeStore();
  const applied = applyWorkspaceGrantMigration(migrationStore, plan);
  assert.equal(applied.ok, true);
  assert.equal(applied.execRegistered, 2);
  assert.equal(applied.dialogueRegistered, 1);
  assert.equal(applied.quarantined, 2);
  assert.equal(migrationStore.hasWorkspace(ws), true);
  assert.equal(migrationStore.hasWorkspace(autoDir), true);
  assert.equal(migrationStore.hasWorkspace(legacyRecord.root), false);
  assert.equal(migrationStore.hasWorkspace(anonymousRecord.root), false);
  assert.equal(migrationStore.hasWorkspace(dialogueDir), false);
  assert.equal(migrationStore.listDialogueRoots().includes(dialogueDir), true);
});

test('overlapping exec and readonly roots allow consult at the root and in nested directories', () => {
  const root = makeSandbox();
  const nested = mkdirp(path.join(root, 'formal'));
  const policy = new WorkspacePolicy({ execRoots: [root], readonlyRoots: [root] });
  for (const cwd of [root, nested]) {
    const result = policy.authorizePath({ permission: 'read', cwd, targetPath: cwd });
    assert.equal(result.ok, true);
    assert.equal(result.matchedRoot, root);
  }
});
