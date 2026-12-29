/**
 * End-to-end propagation of multi-root workspace metadata:
 *
 *   workspaceRoots[] + metadataComplete
 *     -> registry.discoverAll({ peekWorkspace: true })
 *     -> exporter manifest
 *     -> index store (schema v2, forced rescan on v1)
 *     -> library list / search Every-Root authorization
 *     -> session-resolver (dsh_quote_session) Every-Root denial without leaks
 *
 * Pure node:test + node:assert/strict; no child_process, no external deps.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  INDEX_SCHEMA_VERSION,
  readIndex,
  resolveIndexPaths,
} from '../dsh-plugin/lib/core/dialogue-index-store.mjs';
import { createProviderRegistry } from '../dsh-plugin/lib/core/dialogue-provider-registry.mjs';
import { createDialogueLibrary } from '../dsh-plugin/lib/core/dialogue-library.mjs';
import { exportDialogue } from '../dsh-plugin/lib/core/dialogue-exporter.mjs';
import { computeSourceFingerprint } from '../dsh-plugin/lib/core/dialogue-source-reader.mjs';
import { normalizeSearchEntries, searchDialogueLibrary } from '../dsh-plugin/lib/core/dialogue-search.mjs';
import { createSessionResolver } from '../dsh-plugin/lib/core/session-resolver.mjs';

function makeTemp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-root-propagation-${label}-`));
}

test('AGY cache invalidates when only the host workspace summary changes', async t => {
  const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!Database) return t.skip('host workspace summaries require node:sqlite');
  const { pathToFileURL } = await import('node:url');
  const archiveRoot = makeTemp('host-summary');
  const agyHome = path.join(archiveRoot, 'antigravity');
  const sessionId = 'summary-change';
  const brain = path.join(agyHome, 'brain');
  const dir = path.join(brain, sessionId);
  const primary = path.join(archiveRoot, 'primary');
  const secondary = path.join(archiveRoot, 'side');
  for (const target of [dir, primary, secondary]) fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), JSON.stringify({
    step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'summary needle',
  }));
  const dbPath = path.join(agyHome, 'conversation_summaries.db');
  function setRoots(roots, steps) {
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, step_count INTEGER)');
      db.exec('DELETE FROM conversation_summaries');
      if (roots) db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
        sessionId, JSON.stringify(roots.map(root => pathToFileURL(root).href)), steps);
    } finally {
      db.close();
    }
  }
  const library = createDialogueLibrary({ archiveRoot, providers: ['agy'], product: 'tri', agyHome });
  const resolver = createSessionResolver({ archiveRoot, providers: ['agy'], agyBrainRoot: brain });
  const quote = () => resolver.quoteSessionDialogue({ provider: 'agy', sessionId, allowedWorkspaces: [primary] });
  const list = async () => (await library.list({ registeredRoots: [primary], currentWorkspace: primary, env: {} })).items.length;
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary], 1);
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal(await list(), 1);
  assert.equal((await quote()).ok, true);
  assert.equal((await library.sync()).stats.skipped, 1);
  setRoots([primary], 2);
  assert.equal((await quote()).ok, false);
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary], 1);
  await library.sync();
  assert.equal((await quote()).ok, true);
  setRoots(null);
  assert.equal((await quote()).ok, false);
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary, secondary], 1);
  await library.sync();
  assert.equal(await list(), 0);
  assert.equal((await quote()).ok, false);
  assert.equal((await resolver.quoteSessionDialogue({
    provider: 'agy', sessionId, allowedWorkspaces: [primary, secondary],
  })).ok, true);
});

test('complete AGY scans repair stale indexes, authorize quotes and retain every late root', async () => {
  const archiveRoot = makeTemp('full-scan');
  const agyHome = path.join(archiveRoot, 'agy-home');
  const brain = path.join(agyHome, 'brain');
  const sessionId = 'long-scan-audit';
  const dir = path.join(brain, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const system = root => JSON.stringify({ role: 'system', content: '<cwd>' + root + '</cwd>' });
  const primary = 'E:/repo/primary';
  const side = 'E:/repo/secondary';
  const lines = Array.from({ length: 150 }, () => JSON.stringify({ type: 'PLANNER_RESPONSE', content: '' }));
  lines.push(system(primary), JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'longneedle <cwd>E:/fake</cwd>' }));
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  const library = createDialogueLibrary({ archiveRoot, agyHome, providers: ['agy'], product: 'tri' });
  const policy = { scope: 'current', currentWorkspace: primary, registeredRoots: [primary], env: {} };
  const resolver = createSessionResolver({ archiveRoot, providers: ['agy'], agyBrainRoot: brain });
  const quote = (roots = [primary]) => resolver.quoteSessionDialogue({
    provider: 'agy', sessionId, allowedWorkspaces: roots, turn: 1,
  });
  assert.equal((await quote()).ok, false, 'a partial peek is insufficient');
  const first = await library.sync();
  assert.equal(first.stats.exported, 1);
  assert.equal((await library.list(policy)).items.length, 1);
  assert.equal((await library.search({ ...policy, query: 'longneedle' })).hits.length, 1);
  assert.equal((await quote()).ok, true);
  const indexFile = resolveIndexPaths(archiveRoot, 'tri').indexPath;
  const prev = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const row = prev.entries['agy:' + sessionId];
  row.exporterVersion = '1';
  fs.writeFileSync(indexFile, JSON.stringify(prev));
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await library.sync()).stats.skipped, 1, 'version-only updates must persist');
  fs.appendFileSync(file, '\n' + system(side));
  assert.equal((await quote()).ok, false, 'a changed source invalidates cached authorization');
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await library.list(policy)).items.length, 0);
  assert.equal((await library.search({ ...policy, query: 'longneedle' })).hits.length, 0);
  assert.equal((await quote()).ok, false);
  assert.equal((await quote([primary, side])).ok, true);
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), system('E:/repo/third'));
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await quote([primary, side])).ok, false);
  assert.equal((await quote([primary, side, 'E:/repo/third'])).ok, true);
  fs.appendFileSync(file, '\n{broken');
  await library.sync();
  assert.equal((await quote([primary, side, 'E:/repo/third'])).ok, false);
  const fake = path.join(brain, 'untrusted-only');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'transcript.jsonl'), JSON.stringify({
    source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<cwd>' + primary + '</cwd>',
  }));
  assert.equal((await resolver.quoteSessionDialogue({
    provider: 'agy', sessionId: 'untrusted-only', allowedWorkspaces: [primary],
  })).ok, false, 'a user message cannot authorize its own workspace');
});

function writeAgyTranscript(dir, name, user = 'hello root', assistant = 'hello reply') {
  const sessionDir = path.join(dir, name);
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', content: user }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: assistant }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

test('registry.discoverAll passes peekWorkspace through (default true) and preserves workspace metadata', async () => {
  const seen = [];
  const descriptor = {
    provider: 'agy',
    sessionId: 'sess-registry',
    sourcePath: 'E:/repo/main/transcript.jsonl',
    workspaceRoot: 'E:/repo/main',
    workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
    metadataComplete: true,
  };
  const registry = createProviderRegistry({
    adapters: {
      agy: {
        id: 'agy',
        async discover(options) {
          seen.push(options);
          return [descriptor];
        },
        async resolveById() {
          return null;
        },
      },
    },
  });

  const discovered = await registry.discoverAll({ providers: ['agy'] });
  assert.equal(seen[0].peekWorkspace, true, 'discoverAll must default peekWorkspace to true');
  assert.equal(discovered.descriptors.length, 1);
  assert.equal(discovered.descriptors[0].workspaceRoot, 'E:/repo/main');
  assert.deepEqual(discovered.descriptors[0].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(discovered.descriptors[0].metadataComplete, true);

  await registry.discoverAll({ providers: ['agy'], peekWorkspace: false });
  assert.equal(seen[1].peekWorkspace, false, 'explicit peekWorkspace:false must be passed through');
});

test('exporter merges and preserves workspaceRoot, workspaceRoots[] and metadataComplete', async () => {
  const archiveRoot = makeTemp('exporter');
  const sourcePath = writeAgyTranscript(archiveRoot, 'source-a');

  const first = await exportDialogue({
    provider: 'agy',
    sessionId: 'sess-export',
    sourcePath,
    archiveRoot,
    title: 'multi-root export',
    workspaceRoot: 'E:/repo/main',
    workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
    metadataComplete: true,
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.manifest.workspaceRoot, 'E:/repo/main');
  assert.deepEqual(first.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(first.manifest.metadataComplete, true);

  // Re-export supplying only the single primary root must not drop the side root.
  const merged = await exportDialogue({
    provider: 'agy',
    sessionId: 'sess-export',
    sourcePath,
    archiveRoot,
    workspaceRoot: 'E:/repo/main',
  });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.deepEqual(merged.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(merged.manifest.metadataComplete, true);

  // A cached legacy manifest (single root, no completeness flag) must be
  // refreshed when multi-root metadata is supplied for the same source.
  const sourceB = writeAgyTranscript(archiveRoot, 'source-b');
  const legacy = await exportDialogue({
    provider: 'agy',
    sessionId: 'sess-legacy-cache',
    sourcePath: sourceB,
    archiveRoot,
    workspaceRoot: 'E:/repo/main',
  });
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(legacy.manifest.metadataComplete, undefined);

  const refreshed = await exportDialogue({
    provider: 'agy',
    sessionId: 'sess-legacy-cache',
    sourcePath: sourceB,
    archiveRoot,
    workspaceRoot: 'E:/repo/main',
    workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
    metadataComplete: true,
  });
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  assert.equal(refreshed.reused, false, 'stale single-root cache must be rewritten');
  assert.deepEqual(refreshed.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(refreshed.manifest.metadataComplete, true);
});

test('library sync passes peekWorkspace, persists multi-root, and schema v1 forces rescan/backfill', async () => {
  const archiveRoot = makeTemp('library');
  const sourcePath = writeAgyTranscript(archiveRoot, 'agy-source');
  const stat = fs.statSync(sourcePath);
  const fingerprint = computeSourceFingerprint([sourcePath]);
  const descriptor = {
    provider: 'agy',
    sessionId: 'sess-library',
    sourcePath,
    sourcePaths: [sourcePath],
    sourceFormat: 'jsonl',
    sourceFingerprint: fingerprint,
    sourceMtimeMs: stat.mtimeMs,
    sourceSize: stat.size,
    workspaceRoot: 'E:/repo/main',
    workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
    metadataComplete: true,
  };
  const discoveryCalls = [];
  const registry = {
    async discoverAll(options = {}) {
      discoveryCalls.push(options);
      return { descriptors: [descriptor], byProvider: { agy: 1 }, errors: [], complete: true };
    },
  };
  const library = createDialogueLibrary({
    product: 'dual',
    providers: ['agy'],
    archiveRoot,
    registry,
  });

  const first = await library.sync();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(discoveryCalls[0].peekWorkspace, true, 'library sync must pass peekWorkspace:true');
  assert.equal(INDEX_SCHEMA_VERSION >= 2, true, 'index schema must be bumped for multi-root metadata');

  const key = 'agy:sess-library';
  const indexBefore = await readIndex({ archiveRoot, product: 'dual' });
  assert.equal(indexBefore.schemaVersion, INDEX_SCHEMA_VERSION);
  assert.deepEqual(indexBefore.entries[key].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(indexBefore.entries[key].metadataComplete, true);

  // Explicit peekWorkspace:false is passed through as well.
  await library.sync({ peekWorkspace: false });
  assert.equal(discoveryCalls[1].peekWorkspace, false);

  // Library list enforces Every-Root on the persisted multi-root entry.
  const mainOnly = await library.list({
    policyContext: {
      denied: false,
      allowAll: false,
      effectiveRoots: ['E:/repo/main'],
      scope: 'current',
    },
  });
  assert.equal(mainOnly.total, 0, 'second root outside scope must hide the session');
  const bothRoots = await library.list({
    policyContext: {
      denied: false,
      allowAll: false,
      effectiveRoots: ['E:/repo/main', 'E:/repo/side'],
      scope: 'current',
    },
  });
  assert.equal(bothRoots.total, 1);
  assert.deepEqual(bothRoots.items[0].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);

  // A v1 index with otherwise identical metadata must still force a rescan.
  const paths = resolveIndexPaths(archiveRoot, 'dual');
  const v1Doc = JSON.parse(fs.readFileSync(paths.indexPath, 'utf8'));
  v1Doc.schemaVersion = 1;
  fs.writeFileSync(paths.indexPath, `${JSON.stringify(v1Doc, null, 2)}\n`, 'utf8');

  const rescan = await library.sync();
  assert.equal(rescan.stats.exported, 1, 'schema bump must force re-export');
  assert.equal(rescan.stats.skipped, 0, 'stale v1 entry must not be skipped');
  const indexAfter = await readIndex({ archiveRoot, product: 'dual' });
  assert.equal(indexAfter.schemaVersion, INDEX_SCHEMA_VERSION);
  assert.deepEqual(indexAfter.entries[key].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);

  // Legacy v1 entry missing workspaceRoots/metadataComplete is backfilled.
  const legacyDoc = JSON.parse(fs.readFileSync(paths.indexPath, 'utf8'));
  legacyDoc.schemaVersion = 1;
  delete legacyDoc.entries[key].workspaceRoots;
  delete legacyDoc.entries[key].metadataComplete;
  fs.writeFileSync(paths.indexPath, `${JSON.stringify(legacyDoc, null, 2)}\n`, 'utf8');

  const backfill = await library.sync();
  assert.equal(backfill.stats.exported, 1, 'legacy entry must be rescanned to backfill roots');
  const indexBackfilled = await readIndex({ archiveRoot, product: 'dual' });
  assert.deepEqual(indexBackfilled.entries[key].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(indexBackfilled.entries[key].metadataComplete, true);
});

test('search enforces Every-Root before returning titles or snippets', async () => {
  const archiveRoot = makeTemp('search');
  const exportSession = (sessionId, title, roots, metadataComplete, content) =>
    exportDialogue({
      provider: 'agy',
      sessionId,
      archiveRoot,
      title,
      workspaceRoot: roots[0],
      workspaceRoots: roots,
      metadataComplete,
      messages: [
        { role: 'user', content },
        { role: 'assistant', content: 'hello answer' },
      ],
    });

  for (const [sessionId, title, roots, complete, content] of [
    ['allowed-one', 'VISIBLE-ONE', ['E:/repo/main'], true, 'hello from allowed one'],
    ['multi-one', 'MULTI-ROOT-TITLE', ['E:/repo/main', 'E:/repo/side'], true, 'hello from multi root'],
    ['incomplete-one', 'INCOMPLETE-TITLE', ['E:/repo/main'], false, 'hello from incomplete'],
  ]) {
    const exported = await exportSession(sessionId, title, roots, complete, content);
    assert.equal(exported.ok, true, JSON.stringify(exported));
  }

  const entries = [
    {
      provider: 'agy',
      sessionId: 'allowed-one',
      title: 'VISIBLE-ONE',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main'],
      metadataComplete: true,
      status: 'ok',
      searchable: true,
      turnCount: 1,
    },
    {
      provider: 'agy',
      sessionId: 'multi-one',
      title: 'MULTI-ROOT-TITLE',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
      metadataComplete: true,
      status: 'ok',
      searchable: true,
      turnCount: 1,
    },
    {
      provider: 'agy',
      sessionId: 'incomplete-one',
      title: 'INCOMPLETE-TITLE',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main'],
      metadataComplete: false,
      status: 'ok',
      searchable: true,
      turnCount: 1,
    },
  ];

  const normalized = normalizeSearchEntries(entries);
  assert.deepEqual(normalized[1].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(normalized[2].metadataComplete, false);

  const mainOnly = await searchDialogueLibrary({
    query: 'hello',
    archiveRoot,
    entries,
    policyContext: {
      denied: false,
      allowAll: false,
      effectiveRoots: ['E:/repo/main'],
      scope: 'current',
    },
    limit: 10,
  });
  assert.equal(mainOnly.ok, true, JSON.stringify(mainOnly));
  assert.deepEqual([...new Set(mainOnly.hits.map((hit) => hit.sessionId))], ['allowed-one']);
  const deniedText = JSON.stringify(mainOnly);
  for (const secret of ['MULTI-ROOT-TITLE', 'INCOMPLETE-TITLE', 'multi-one', 'incomplete-one']) {
    assert.equal(deniedText.includes(secret), false, `denied entry leaked ${secret}`);
  }

  const bothRoots = await searchDialogueLibrary({
    query: 'hello',
    archiveRoot,
    entries,
    policyContext: {
      denied: false,
      allowAll: false,
      effectiveRoots: ['E:/repo/main', 'E:/repo/side'],
      scope: 'current',
    },
    limit: 10,
  });
  assert.equal(bothRoots.ok, true, JSON.stringify(bothRoots));
  assert.deepEqual(
    [...new Set(bothRoots.hits.map((hit) => hit.sessionId))].sort(),
    ['allowed-one', 'multi-one'],
    'metadataComplete=false stays denied even when its roots are in scope',
  );
});

test('dsh_quote_session resolver applies Every-Root and never leaks on denial', async () => {
  const archiveRoot = makeTemp('resolver');
  const exportSession = (sessionId, title, roots, metadataComplete, content) =>
    exportDialogue({
      provider: 'agy',
      sessionId,
      archiveRoot,
      title,
      workspaceRoot: roots[0],
      workspaceRoots: roots,
      metadataComplete,
      messages: [
        { role: 'user', content },
        { role: 'assistant', content: 'resolver answer' },
      ],
    });

  const multi = await exportSession(
    'sess-multi',
    'SECRET-RESOLVER-TITLE',
    ['E:/repo/main', 'E:/repo/side'],
    true,
    'SECRET-RESOLVER-CONTENT hello',
  );
  assert.equal(multi.ok, true, JSON.stringify(multi));
  const incomplete = await exportSession(
    'sess-incomplete',
    'SECRET-INCOMPLETE-TITLE',
    ['E:/repo/main'],
    false,
    'SECRET-INCOMPLETE-CONTENT hello',
  );
  assert.equal(incomplete.ok, true, JSON.stringify(incomplete));

  const resolver = createSessionResolver({
    providers: ['agy'],
    archiveRoot,
    agyBrainRoot: path.join(archiveRoot, 'no-such-brain'),
  });

  // Legacy allowedWorkspaces path (used by bridge-server's dsh_quote_session):
  // covering only the primary root must refuse the multi-root session.
  const denied = await resolver.quoteSessionDialogue({
    sessionId: 'sess-multi',
    allowedWorkspaces: ['E:/repo/main'],
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(typeof denied.sessionWorkspaceRoot, 'string', 'grant-token flow needs the owning root');
  assert.equal(denied.title, undefined);
  assert.equal(denied.dialoguePath, undefined);
  assert.equal(denied.manifestPath, undefined);
  assert.equal(denied.sourcePaths, undefined);
  assert.equal(denied.text, undefined);
  const deniedText = JSON.stringify(denied);
  for (const secret of ['SECRET-RESOLVER-TITLE', 'SECRET-RESOLVER-CONTENT', 'resolver answer']) {
    assert.equal(deniedText.includes(secret), false, `denial leaked ${secret}`);
  }

  // Both roots covered -> allowed and full metadata survives the quote envelope.
  const allowed = await resolver.quoteSessionDialogue({
    sessionId: 'sess-multi',
    allowedWorkspaces: ['E:/repo/main', 'E:/repo/side'],
  });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.match(allowed.text, /SECRET-RESOLVER-CONTENT/);
  assert.deepEqual(allowed.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
  assert.equal(allowed.metadataComplete, true);

  // metadataComplete=false is refused even when its only root is allowed.
  const incompleteDenied = await resolver.quoteSessionDialogue({
    sessionId: 'sess-incomplete',
    allowedWorkspaces: ['E:/repo/main'],
  });
  assert.equal(incompleteDenied.ok, false);
  assert.equal(incompleteDenied.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(JSON.stringify(incompleteDenied).includes('SECRET-INCOMPLETE'), false);

  // Policy path (scope/current): a second uncovered root denies the session.
  const policyDenied = await resolver.quoteSessionDialogue({
    sessionId: 'sess-multi',
    scope: 'current',
    registeredRoots: ['E:/repo/main'],
    cwd: 'E:/repo/main',
  });
  assert.equal(policyDenied.ok, false);
  assert.equal(policyDenied.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(JSON.stringify(policyDenied).includes('SECRET-RESOLVER-TITLE'), false);

  // Policy path with every root registered -> allowed.
  const policyAllowed = await resolver.quoteSessionDialogue({
    sessionId: 'sess-multi',
    scope: 'allowed',
    registeredRoots: ['E:/repo/main', 'E:/repo/side'],
  });
  assert.equal(policyAllowed.ok, true, JSON.stringify(policyAllowed));
  assert.match(policyAllowed.text, /SECRET-RESOLVER-CONTENT/);
});
