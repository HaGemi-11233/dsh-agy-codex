/**
 * P0-B dialogue exporter test suite (Wave 1 / Chunk 1B).
 *
 * Covers the contracts that make the archived dialogue trustworthy:
 *   - AGY JSONL noise filtering (`SYSTEM_MESSAGE`, empty `PLANNER_RESPONSE`,
 *     `tool_calls`, malformed lines);
 *   - Codex extraction, host-injection exclusion and streaming/duplicate merge;
 *   - DSH extraction plus live appends beyond `CONTEXT_MESSAGE_LIMIT = 50`;
 *   - streaming `.jsonl.zstd` export and offset-exact slicing of the result;
 *   - AGY multi-file `sourcePaths` sets plus fingerprint-driven re-export;
 *   - `ZSTD_DECODER_UNAVAILABLE` degradation that never blanks an archive;
 *   - `status` / `reasonCode` / `retryable` for an oversized or aborted source;
 *   - `withSessionLock` + `atomicWriteFile` under concurrent export/append;
 *   - `exporterVersion` / `sourceFormat` / `sourceFingerprint` on disk, with
 *     legacy `schemaVersion: 1` manifests still readable;
 *   - mtime/size/hash cache reuse and deterministic refresh;
 *   - offset-exact slicing when a body literally contains `## User · 2`;
 *   - provider trimming via `createDialogueExporter({ providers: [...] })`;
 *   - bounded `extractEvidenceForTurn` output.
 *
 * `node:test` + `node:assert/strict` only, Node.js >= 20, no npm dependency,
 * no child process, no network, no model. Fixtures live in `os.tmpdir()`.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';

import {
  ARCHIVE_DIR_ENV,
  DEFAULT_EVIDENCE_MAX_CHARS,
  DEFAULT_SLICE_MAX_CHARS,
  DIALOGUE_FILE,
  EXPORTER_VERSION,
  MANIFEST_FILE,
  SCHEMA_VERSION,
  appendDshDialogueTurn,
  createDialogueExporter,
  exportDialogue,
  extractAgyDialogue,
  extractCodexDialogue,
  extractDshDialogue,
  extractEvidenceForTurn,
  readDialogueSlice,
  renderDialogueMarkdown,
  resolveArchiveRoot,
  resolveDialogueLockPath,
  resolveSessionPaths,
  safeSessionId,
} from '../dsh-plugin/lib/core/dialogue-exporter.mjs';

import { computeSourceFingerprint, detectSourceFormat } from '../dsh-plugin/lib/core/dialogue-source-reader.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p0b-dialogue-'));
let caseCounter = 0;

/** Fresh isolated archive root for one test case. */
function newRoot() {
  caseCounter += 1;
  const dir = path.join(sandboxRoot, `case-${caseCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function dshV4Events() {
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '公开问题' }] };
  const answer = {
    role: 'assistant', source: { kind: 'model' },
    content: [
      { type: 'reasoning', text: 'private' },
      { type: 'tool-call', text: 'internal command' },
      { type: 'text', text: '公开回答' },
    ],
  };
  return [
    { type: 'session', version: 4 },
    { type: 'agent/inbox/spliced', data: { inserted: [user] } },
    { type: 'user/message', seq: 7, time: 1700000000000, data: user },
    { type: 'user/message', seq: 8, data: { ...user, source: { kind: 'runtime-context' } } },
    { type: 'user/message', seq: 9, data: { ...user, source: { kind: 'unknown' } } },
    { type: 'tool/result', seq: 10, data: { message: answer } },
    { type: 'assistant/message', seq: 11, data: { message: { ...answer, content: answer.content.slice(0, 2) } } },
    { type: 'assistant/message', seq: 12, time: 1700000001000, data: { message: answer } },
  ];
}

test('DSH v4 events only expose public text and preserve the envelope sequence', () => {
  const { turns } = extractDshDialogue(jsonl(dshV4Events()));
  assert.deepEqual(turns.map(({ role, content, sourceSeq }) => [role, content, sourceSeq]), [
    ['user', '公开问题', 7], ['assistant', '公开回答', 12],
  ]);
});

test('DSH v4 refreshes a v1 empty archive with an unchanged source once', async () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'session.v4.jsonl');
  fs.writeFileSync(sourcePath, jsonl(dshV4Events()));
  const request = { provider: 'dsh', sessionId: 'v4-refresh', archiveRoot, sourcePath };
  const first = await exportDialogue(request);
  const old = { ...first.manifest, exporterVersion: 1, turnCount: 0, turnOffsets: [] };
  fs.writeFileSync(first.manifestPath, JSON.stringify(old));
  fs.writeFileSync(first.dialoguePath, '');
  const refreshed = await exportDialogue(request);
  assert.equal(refreshed.turnCount, 2);
  assert.equal(refreshed.manifest.firstTurnAt, '2023-11-14T22:13:20.000Z');
  assert.equal(refreshed.manifest.lastTurnAt, '2023-11-14T22:13:21.000Z');
  assert.equal((await exportDialogue(request)).reused, true);
});

/** Join JSON records into a JSONL transcript. */
function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

/** Sorted directory listing of one archived session. */
function archiveFiles(sessionPaths) {
  return fs.readdirSync(sessionPaths.dir).sort();
}

/**
 * Native-tier zstd stand-in: the "decompressor" is a passthrough `Transform`,
 * so a fixture holding plain JSONL bytes exercises the whole `.jsonl.zstd`
 * streaming pipeline without needing a real zstd binary on the host.
 */
function passthroughZlib() {
  return {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
}

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Rendering + byte offsets
// ---------------------------------------------------------------------------

test('renderDialogueMarkdown preserves Markdown, falls back the title and labels bridge turns', () => {
  const rendered = renderDialogueMarkdown({
    provider: 'agy',
    sessionId: 's1',
    turns: [
      { role: 'user', content: '原始问题\n\n```js\nconst a = 1;\n```' },
      { role: 'assistant', content: '## 小节\n\n| a | b |\n| - | - |\n| 1 | 2 |' },
      { role: 'user', content: '桥转发内容', sourceLabel: 'AGY → DSH' },
    ],
  });

  assert.match(rendered.markdown, /^# agy session s1\n/);
  assert.match(rendered.markdown, /## User · 1/);
  assert.match(rendered.markdown, /## AGY · 2/);
  // A non-human bridge source must never masquerade as `User`.
  assert.match(rendered.markdown, /## AGY → DSH · 3/);
  assert.match(rendered.markdown, /```js\nconst a = 1;\n```/);
  assert.match(rendered.markdown, /\| 1 \| 2 \|/);
  assert.equal(rendered.lineCount, rendered.markdown.split('\n').length - 1);
  assert.equal(rendered.turnOffsets.length, 3);

  const bytes = Buffer.from(rendered.markdown, 'utf8');
  for (const offset of rendered.turnOffsets) {
    const slice = bytes.subarray(offset.startByte, offset.endByte).toString('utf8');
    assert.ok(slice.startsWith(`## ${offset.heading} · ${offset.turn}\n`), `turn ${offset.turn} heading`);
    assert.ok(slice.endsWith('\n'), `turn ${offset.turn} terminator`);
  }
  // Exact byte equality for the second turn (1-based lines, no reflow).
  const second = rendered.turnOffsets[1];
  assert.equal(
    bytes.subarray(second.startByte, second.endByte).toString('utf8'),
    '## AGY · 2\n## 小节\n\n| a | b |\n| - | - |\n| 1 | 2 |\n',
  );
  assert.equal(rendered.turnOffsets[1].startLine, 10);
  // Ranges are strictly ordered and never overlap.
  for (let index = 1; index < rendered.turnOffsets.length; index += 1) {
    assert.ok(rendered.turnOffsets[index].startByte > rendered.turnOffsets[index - 1].endByte);
  }
});

// ---------------------------------------------------------------------------
// AGY adapter
// ---------------------------------------------------------------------------

test('extractAgyDialogue keeps only USER_INPUT and non-empty PLANNER_RESPONSE', () => {
  const agyJsonl = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>帮我重构登录模块</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":"E:/repo"}</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>{}</USER_SETTINGS_CHANGE>',
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', content: 'not a human turn' },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      content: '## 方案\n\n```js\nconst a = 1;\n```',
      thinking: '内部思考',
    },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', thinking: '只有思考' },
    { step_index: 4, source: 'MODEL', type: 'TOOL_CALL', content: '[{"name":"shell"}]' },
    'not json at all',
    { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第二步：改测试' },
  ]
    .map((record) => (typeof record === 'string' ? record : JSON.stringify(record)))
    .join('\n');

  const result = extractAgyDialogue(agyJsonl);
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'agy');
  assert.deepEqual(result.turns.map((turn) => turn.role), ['user', 'assistant', 'assistant']);
  assert.equal(result.turns[0].content, '帮我重构登录模块');
  assert.match(result.turns[1].content, /```js/);
  assert.equal(result.turns[1].content.includes('内部思考'), false);
  assert.equal(result.turns[2].content, '第二步：改测试');
  assert.equal(result.stats.skipped, 3);
  assert.equal(result.stats.badLines, 1);
  assert.equal(result.turns[0].sourceLine, 1);

  // No <USER_REQUEST> tag: the cleaned text is used verbatim.
  const untagged = extractAgyDialogue(
    JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '直接文本 <EPHEMERAL_MESSAGE>ignore me</EPHEMERAL_MESSAGE>',
    }),
  );
  assert.equal(untagged.turns.length, 1);
  assert.equal(untagged.turns[0].content, '直接文本');
});

// ---------------------------------------------------------------------------
// Codex adapter
// ---------------------------------------------------------------------------

test('extractCodexDialogue drops host injection, tool events and streaming duplicates', () => {
  const codexJsonl = jsonl([
    { type: 'session_meta', payload: { id: 'thread-1', instructions: '<INSTRUCTIONS>hidden</INSTRUCTIONS>' } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<environment_context>\n<cwd>E:/repo</cwd>\n</environment_context>' }],
      },
    },
    { type: 'event_msg', payload: { type: 'user_message', message: '帮我修掉 logger 拼写错误' } },
    { type: 'turn_context', payload: { turn_id: 'turn-1' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '定位到 ' }] } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '定位到 logger 拼写错误' }] },
    },
    { type: 'event_msg', payload: { type: 'agent_message', message: '定位到 logger 拼写错误' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"rg logger"}' } },
    { type: 'reasoning', payload: { text: '内心独白' } },
    { type: 'additional_tools', payload: {} },
  ]);

  const result = extractCodexDialogue(codexJsonl);
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'codex');
  assert.deepEqual(result.turns.map((turn) => turn.role), ['user', 'assistant']);
  assert.equal(result.turns[0].content, '帮我修掉 logger 拼写错误');
  // Streaming prefix delta + terminal duplicate collapse to one answer.
  assert.equal(result.turns[1].content, '定位到 logger 拼写错误');
  assert.equal(result.turns[1].content.includes('内心独白'), false);

  // A genuinely repeated human message separated by a reply is preserved.
  const repeated = extractCodexDialogue(
    jsonl([
      { type: 'event_msg', payload: { type: 'user_message', message: '继续' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: '好的' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '继续' } },
    ]),
  );
  assert.deepEqual(repeated.turns.map((turn) => turn.content), ['继续', '好的', '继续']);
});

// ---------------------------------------------------------------------------
// DSH adapter + live appends past the 50-message window
// ---------------------------------------------------------------------------

test('extractDshDialogue keeps public roles only (array and JSONL input)', () => {
  const parsed = extractDshDialogue([
    { role: 'system', content: 'hidden instruction' },
    { role: 'user', content: '第一问' },
    { role: 'tool', content: 'tool output' },
    { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
    { role: 'user', content: '   ' },
  ]);
  assert.deepEqual(parsed.turns.map((turn) => turn.content), ['第一问', '第一答']);
  assert.deepEqual(parsed.turns.map((turn) => turn.role), ['user', 'assistant']);

  const fromJsonl = extractDshDialogue(
    `${JSON.stringify({ role: 'human', content: '人类' })}\n${JSON.stringify({ role: 'ai', content: '回答' })}\n`,
  );
  assert.deepEqual(fromJsonl.turns.map((turn) => turn.content), ['人类', '回答']);
});

test('appendDshDialogueTurn keeps every turn past CONTEXT_MESSAGE_LIMIT (50)', async () => {
  const archiveRoot = newRoot();
  const workspaceRoot = 'E:/repo';

  for (let index = 0; index < 30; index += 1) {
    const user = await appendDshDialogueTurn({
      archiveRoot,
      sessionId: 'long',
      title: '长会话',
      workspaceRoot,
      role: 'user',
      content: `问题 ${index}`,
      seq: index * 2,
    });
    assert.equal(user.ok, true);
    assert.equal(user.appended, true);
    const assistant = await appendDshDialogueTurn({
      archiveRoot,
      sessionId: 'long',
      title: '长会话',
      workspaceRoot,
      role: 'assistant',
      content: `回答 ${index}`,
      seq: index * 2 + 1,
    });
    assert.equal(assistant.ok, true);
    assert.equal(assistant.appended, true);
  }

  const paths = resolveSessionPaths({ archiveRoot, provider: 'dsh', sessionId: 'long' });
  const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
  assert.equal(manifest.turnCount, 60);
  assert.equal(manifest.messageCount, 60);
  assert.equal(manifest.turnOffsets.length, 60);
  assert.equal(manifest.lastSourceSeq, 59);
  assert.equal(manifest.workspaceRoot, workspaceRoot);
  assert.equal(manifest.title, '长会话');
  // Every manifest written by this exporter is tagged, still on schema 1.
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(manifest.exporterVersion, EXPORTER_VERSION);
  // 60 > 55: nothing was window-trimmed.
  assert.match(fs.readFileSync(paths.dialoguePath, 'utf8'), /回答 29/);

  const lastTurn = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'long', turn: 60, maxChars: 100_000 });
  assert.equal(lastTurn.ok, true);
  assert.match(lastTurn.text, /## DSH · 60/);
  assert.match(lastTurn.text, /回答 29/);
  assert.equal(lastTurn.totalTurns, 60);

  // Repeating the last seq is an idempotent no-op.
  const duplicate = await appendDshDialogueTurn({
    archiveRoot,
    sessionId: 'long',
    role: 'assistant',
    content: '重复正文',
    seq: 59,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.appended, false);
  assert.equal(duplicate.reason, 'DUPLICATE_SEQ');
  const afterDuplicate = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
  assert.equal(afterDuplicate.turnCount, 60);

  // Internal roles and empty bodies are rejected.
  assert.equal((await appendDshDialogueTurn({ archiveRoot, sessionId: 'long', role: 'system', content: 'x' })).ok, false);
  assert.equal((await appendDshDialogueTurn({ archiveRoot, sessionId: 'long', role: 'user', content: '   ' })).ok, false);
});

// ---------------------------------------------------------------------------
// Cache reuse + refresh
// ---------------------------------------------------------------------------

test('exportDialogue reuses an unchanged archive and refreshes after the source grows', async () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'agy-transcript.jsonl');
  fs.writeFileSync(
    sourcePath,
    jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第一问</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第一答' },
    ]),
  );

  const first = await exportDialogue({
    provider: 'agy',
    sessionId: 'cache-1',
    sourcePath,
    archiveRoot,
    title: '缓存测试',
    workspaceRoot: 'E:/repo',
  });
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.equal(first.turnCount, 2);
  assert.equal(first.status, 'ok');

  const manifest = first.manifest;
  for (const key of [
    'schemaVersion',
    'provider',
    'sessionId',
    'title',
    'workspaceRoot',
    'sourcePath',
    'dialoguePath',
    'messageCount',
    'turnCount',
    'lastSourceSeq',
    'sourceMtimeMs',
    'sourceSize',
    'complete',
    'sourceAvailable',
    'turnOffsets',
    'updatedAt',
  ]) {
    assert.ok(key in manifest, `manifest missing field: ${key}`);
  }
  // New, additive metadata.
  for (const key of ['exporterVersion', 'sourceFormat', 'sourceFingerprint', 'sourcePaths', 'firstTurnAt', 'lastTurnAt']) {
    assert.ok(key in manifest, `manifest missing field: ${key}`);
  }
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(manifest.exporterVersion, EXPORTER_VERSION);
  assert.equal(manifest.provider, 'agy');
  assert.equal(manifest.sessionId, 'cache-1');
  assert.equal(manifest.title, '缓存测试');
  assert.equal(manifest.complete, true);
  assert.equal(manifest.sourceAvailable, true);
  assert.equal(manifest.sourceSize, fs.statSync(sourcePath).size);
  assert.equal(manifest.sourceFormat, detectSourceFormat(sourcePath));
  assert.equal(manifest.sourceFingerprint, computeSourceFingerprint([sourcePath]));
  assert.deepEqual(manifest.sourcePaths, [path.resolve(sourcePath)]);
  assert.equal(manifest.dialoguePath, first.dialoguePath);
  assert.ok(Array.isArray(manifest.turnOffsets) && manifest.turnOffsets.length === 2);

  // Unchanged source: no rewrite at all.
  const dialogueBefore = fs.readFileSync(first.dialoguePath, 'utf8');
  const manifestBefore = fs.readFileSync(first.manifestPath, 'utf8');
  const second = await exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(fs.readFileSync(first.dialoguePath, 'utf8'), dialogueBefore);
  assert.equal(fs.readFileSync(first.manifestPath, 'utf8'), manifestBefore);

  // Source grows: deterministic re-extraction.
  fs.appendFileSync(
    sourcePath,
    jsonl([{ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第二问</USER_REQUEST>' }]),
  );
  const third = await exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(third.ok, true);
  assert.equal(third.reused, false);
  assert.equal(third.turnCount, 3);
  assert.match(fs.readFileSync(third.dialoguePath, 'utf8'), /第二问/);
  assert.notEqual(third.manifest.sourceFingerprint, manifest.sourceFingerprint);

  // `force` always re-extracts, even when the source is unchanged.
  const forced = await exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.reused, false);

  // Missing source degrades to the cached archive instead of losing it.
  fs.rmSync(sourcePath);
  const degraded = await exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.reused, true);
  assert.equal(degraded.reason, 'SOURCE_MISSING');
  assert.equal(degraded.reasonCode, 'SOURCE_NOT_FOUND');
  assert.equal(degraded.turnCount, 3);
  assert.equal(fs.readFileSync(first.dialoguePath, 'utf8').includes('第二问'), true);
});

// ---------------------------------------------------------------------------
// Compressed sources (.jsonl.zstd)
// ---------------------------------------------------------------------------

test('exportDialogue streams a .jsonl.zstd source and slices it byte-exactly', async () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'transcript-1.jsonl.zstd');
  fs.writeFileSync(
    sourcePath,
    jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>压缩问题</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '压缩回答\n\n```js\nconst a = 1;\n```' },
    ]),
  );

  const exported = await exportDialogue({
    provider: 'agy',
    sessionId: 'zstd-1',
    sourcePath,
    archiveRoot,
    title: '压缩源',
    disableCli: true,
    zlibModule: passthroughZlib(),
  });

  assert.equal(exported.ok, true);
  assert.equal(exported.status, 'ok');
  assert.equal(exported.turnCount, 2);
  assert.equal(exported.sourceFormat, 'jsonl.zstd');
  assert.equal(exported.manifest.sourceFormat, detectSourceFormat(sourcePath));
  assert.equal(exported.manifest.sourceFingerprint, computeSourceFingerprint([sourcePath]));
  assert.equal(exported.manifest.exporterVersion, EXPORTER_VERSION);
  assert.equal(exported.sourceLineCount, 2);

  const slice = readDialogueSlice({ archiveRoot, provider: 'agy', sessionId: 'zstd-1', turn: 2, maxChars: 100_000 });
  assert.equal(slice.ok, true);
  assert.equal(slice.totalTurns, 2);
  assert.match(slice.text, /## AGY · 2/);
  assert.match(slice.text, /const a = 1;/);

  // Same fingerprint -> the archive is reused without touching the decoder.
  const dialogueBefore = fs.readFileSync(exported.dialoguePath, 'utf8');
  const reused = await exportDialogue({
    provider: 'agy',
    sessionId: 'zstd-1',
    sourcePath,
    archiveRoot,
    disableCli: true,
    zlibModule: passthroughZlib(),
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(fs.readFileSync(exported.dialoguePath, 'utf8'), dialogueBefore);
});

// ---------------------------------------------------------------------------
// AGY multi-file source sets
// ---------------------------------------------------------------------------

test('exportDialogue reads an AGY sourcePaths set and re-exports when the fingerprint changes', async () => {
  const archiveRoot = newRoot();
  const setDir = path.join(archiveRoot, 'transcripts');
  fs.mkdirSync(setDir, { recursive: true });
  const firstPath = path.join(setDir, 'transcript-1.jsonl');
  const secondPath = path.join(setDir, 'transcript-2.jsonl');

  // The first file deliberately has no trailing newline: the reader must not
  // glue its last line onto the first line of the next file.
  fs.writeFileSync(
    firstPath,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>集合问题</USER_REQUEST>',
    }),
  );
  fs.writeFileSync(
    secondPath,
    jsonl([{ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '集合回答' }]),
  );

  const first = await exportDialogue({
    provider: 'agy',
    sessionId: 'agy-set',
    archiveRoot,
    sourcePaths: [firstPath, secondPath],
  });
  assert.equal(first.ok, true);
  assert.equal(first.turnCount, 2);
  assert.deepEqual(first.manifest.sourcePaths, [path.resolve(firstPath), path.resolve(secondPath)]);
  assert.equal(first.manifest.sourcePath, path.resolve(firstPath));
  assert.equal(first.manifest.sourceFormat, 'jsonl');
  assert.equal(first.manifest.sourceFingerprint, computeSourceFingerprint([firstPath, secondPath]));
  assert.equal(first.manifest.title, 'agy session agy-set');
  // Both files contributed a turn: no gluing, no lost record.
  assert.match(fs.readFileSync(first.dialoguePath, 'utf8'), /集合问题/);
  assert.match(fs.readFileSync(first.dialoguePath, 'utf8'), /集合回答/);

  // Enumeration order is not identity: the reversed set reuses the archive.
  const reordered = await exportDialogue({
    provider: 'agy',
    sessionId: 'agy-set',
    archiveRoot,
    sourcePaths: [secondPath, firstPath],
  });
  assert.equal(reordered.ok, true);
  assert.equal(reordered.reused, true);

  // Growing the second transcript changes the set fingerprint -> re-export.
  fs.appendFileSync(
    secondPath,
    jsonl([{ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>追问</USER_REQUEST>' }]),
  );
  const grown = await exportDialogue({
    provider: 'agy',
    sessionId: 'agy-set',
    archiveRoot,
    sourcePaths: [firstPath, secondPath],
  });
  assert.equal(grown.ok, true);
  assert.equal(grown.reused, false);
  assert.equal(grown.turnCount, 3);
  assert.notEqual(grown.manifest.sourceFingerprint, first.manifest.sourceFingerprint);

  const slice = readDialogueSlice({
    archiveRoot,
    provider: 'agy',
    sessionId: 'agy-set',
    fromTurn: 2,
    toTurn: 3,
    maxChars: 100_000,
  });
  assert.equal(slice.ok, true);
  assert.match(slice.text, /集合回答/);
  assert.match(slice.text, /追问/);
});

// ---------------------------------------------------------------------------
// Degradation: no decoder, no empty archive
// ---------------------------------------------------------------------------

test('a missing zstd decoder degrades instead of writing an empty dialogue', async () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'transcript.jsonl.zstd');
  const transcript = jsonl([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>解码问题</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '解码回答' },
  ]);
  fs.writeFileSync(sourcePath, transcript);

  const paths = resolveSessionPaths({ archiveRoot, provider: 'agy', sessionId: 'no-decoder' });
  const degraded = await exportDialogue({
    provider: 'agy',
    sessionId: 'no-decoder',
    sourcePath,
    archiveRoot,
    disableNative: true,
    disableCli: true,
  });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(degraded.retryable, true);
  assert.equal(degraded.written, false);
  // Nothing at all: never a truncated or empty `dialogue.md`.
  assert.equal(fs.existsSync(paths.dialoguePath), false);
  assert.equal(fs.existsSync(paths.manifestPath), false);

  // With a decoder the archive is built.
  const healthy = await exportDialogue({
    provider: 'agy',
    sessionId: 'no-decoder',
    sourcePath,
    archiveRoot,
    disableCli: true,
    zlibModule: passthroughZlib(),
  });
  assert.equal(healthy.ok, true);
  const goodDialogue = fs.readFileSync(healthy.dialoguePath, 'utf8');
  assert.ok(goodDialogue.length > 0);

  // Losing the decoder must serve that archive back untouched.
  const lost = await exportDialogue({
    provider: 'agy',
    sessionId: 'no-decoder',
    sourcePath,
    archiveRoot,
    disableNative: true,
    disableCli: true,
    force: true,
  });
  assert.equal(lost.ok, true);
  assert.equal(lost.reused, true);
  assert.equal(lost.degraded, true);
  assert.equal(lost.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
  assert.equal(lost.status, 'degraded');
  assert.equal(lost.retryable, true);
  assert.equal(lost.turnCount, 2);
  assert.equal(fs.readFileSync(healthy.dialoguePath, 'utf8'), goodDialogue);
  assert.equal(JSON.parse(fs.readFileSync(healthy.manifestPath, 'utf8')).turnCount, 2);
  assert.deepEqual(archiveFiles(paths), [DIALOGUE_FILE, MANIFEST_FILE].sort());
});

test('source failures carry status/reasonCode/retryable and never write partial artifacts', async () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'big.jsonl');
  fs.writeFileSync(
    sourcePath,
    jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>超限问题</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '超限回答' },
    ]),
  );

  const tooLarge = await exportDialogue({
    provider: 'agy',
    sessionId: 'too-large',
    sourcePath,
    archiveRoot,
    maxBytes: 16,
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.status, 'error');
  assert.equal(tooLarge.reasonCode, 'SOURCE_TOO_LARGE');
  assert.equal(tooLarge.retryable, false);
  const tooLargePaths = resolveSessionPaths({ archiveRoot, provider: 'agy', sessionId: 'too-large' });
  assert.equal(fs.existsSync(tooLargePaths.dialoguePath), false);
  assert.equal(fs.existsSync(tooLargePaths.manifestPath), false);

  const aborted = await exportDialogue({
    provider: 'agy',
    sessionId: 'aborted',
    sourcePath,
    archiveRoot,
    signal: AbortSignal.abort(),
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.reasonCode, 'SOURCE_ABORTED');
  assert.equal(aborted.status, 'error');
  assert.equal(aborted.retryable, true);

  const notFile = await exportDialogue({
    provider: 'agy',
    sessionId: 'not-a-file',
    sourcePath: archiveRoot,
    archiveRoot,
  });
  assert.equal(notFile.ok, false);
  assert.equal(notFile.error, 'SOURCE_NOT_FILE');

  const missing = await exportDialogue({
    provider: 'agy',
    sessionId: 'missing',
    sourcePath: path.join(archiveRoot, 'nope.jsonl'),
    archiveRoot,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'SOURCE_MISSING');
  assert.equal(missing.reasonCode, 'SOURCE_NOT_FOUND');
  assert.equal(missing.retryable, true);
});

// ---------------------------------------------------------------------------
// Session lock: concurrency safety
// ---------------------------------------------------------------------------

test('withSessionLock serialises concurrent exports and appends without corrupting the archive', async () => {
  const archiveRoot = newRoot();
  const exportPaths = resolveSessionPaths({ archiveRoot, provider: 'dsh', sessionId: 'race' });

  // Both artifacts of one session must share one lock, which lives outside the
  // session directory.
  const lockPath = resolveDialogueLockPath({ archiveRoot, provider: 'dsh', sessionId: 'race' });
  assert.equal(lockPath, path.join(path.resolve(archiveRoot), 'dsh', 'locks', 'race.lock'));
  assert.notEqual(path.dirname(lockPath), path.dirname(exportPaths.dialoguePath));

  // Concurrent full exports of DIFFERENT content for the same session.
  const exports = await Promise.all(
    [0, 1, 2, 3, 4, 5].map((index) =>
      exportDialogue({
        provider: 'dsh',
        sessionId: 'race',
        archiveRoot,
        force: true,
        messages: [
          { role: 'user', content: `并发问题 ${index}` },
          { role: 'assistant', content: `并发回答 ${index}` },
        ],
      }),
    ),
  );
  for (const result of exports) assert.equal(result.ok, true);

  // The survives-on-disk archive is one consistent pair: every manifest offset
  // must map onto the heading it claims, never onto another writer's bytes.
  const manifest = JSON.parse(fs.readFileSync(exportPaths.manifestPath, 'utf8'));
  const bytes = fs.readFileSync(exportPaths.dialoguePath);
  assert.equal(manifest.turnCount, 2);
  assert.equal(manifest.turnOffsets.length, 2);
  for (const offset of manifest.turnOffsets) {
    const slice = bytes.subarray(offset.startByte, offset.endByte).toString('utf8');
    assert.ok(
      slice.startsWith(`## ${offset.heading} · ${offset.turn}\n`),
      `offset pair must match the dialogue on disk (turn ${offset.turn})`,
    );
  }
  // No temp file, no partial artifact, no lock left behind.
  assert.deepEqual(archiveFiles(exportPaths), [DIALOGUE_FILE, MANIFEST_FILE].sort());
  assert.equal(fs.existsSync(lockPath), false);

  // Concurrent appends must compose instead of losing updates.
  const appendPaths = resolveSessionPaths({ archiveRoot, provider: 'dsh', sessionId: 'race-append' });
  const appends = await Promise.all(
    [0, 1, 2, 3, 4, 5, 6, 7].map((seq) =>
      appendDshDialogueTurn({
        archiveRoot,
        provider: 'dsh',
        sessionId: 'race-append',
        role: seq % 2 === 0 ? 'user' : 'assistant',
        content: `增量 ${seq}`,
        seq,
      }),
    ),
  );
  for (const result of appends) assert.equal(result.ok, true);
  for (const result of appends) assert.equal(result.appended, true);

  const after = JSON.parse(fs.readFileSync(appendPaths.manifestPath, 'utf8'));
  assert.equal(after.turnCount, 8);
  assert.equal(after.messageCount, 8);
  assert.equal(after.lastSourceSeq, 7);
  const whole = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'race-append', maxChars: 100_000 });
  assert.equal(whole.ok, true);
  assert.equal(whole.totalTurns, 8);
  for (const seq of [0, 1, 2, 3, 4, 5, 6, 7]) assert.match(whole.text, new RegExp(`增量 ${seq}`));
  assert.deepEqual(archiveFiles(appendPaths), [DIALOGUE_FILE, MANIFEST_FILE].sort());
});

// ---------------------------------------------------------------------------
// Offset-exact slicing
// ---------------------------------------------------------------------------

test('turnOffsets slicing never mis-slices a body containing "## User · 2"', async () => {
  const archiveRoot = newRoot();
  const turns = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '示例原文：\n\n## User · 2\n\n上面这行只是被引用的旧对话片段。' },
    { role: 'user', content: '真正的第三轮问题' },
    { role: 'assistant', content: '真正的第四轮答案' },
  ];

  const exported = await exportDialogue({
    provider: 'dsh',
    sessionId: 'literal',
    archiveRoot,
    messages: turns,
    title: '字面量',
  });
  assert.equal(exported.ok, true);
  assert.equal(exported.manifest.turnCount, 4);
  assert.deepEqual(exported.manifest.turnOffsets.map((offset) => offset.turn), [1, 2, 3, 4]);

  // Turn 2 contains the literal heading and must stay intact.
  const second = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'literal', turn: 2, maxChars: 100_000 });
  assert.equal(second.ok, true);
  assert.ok(second.text.includes('## User · 2'));
  assert.ok(second.text.includes('上面这行只是被引用的旧对话片段。'));
  assert.equal(second.text.includes('真正的第三轮问题'), false);
  assert.equal(second.text.includes('真正的第四轮答案'), false);

  // Turn 3 starts at its own offset, not after the nested heading.
  const third = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'literal', turn: 3, maxChars: 100_000 });
  assert.equal(third.ok, true);
  assert.equal(third.text.includes('## User · 2'), false);
  assert.ok(third.text.includes('真正的第三轮问题'));
  assert.match(third.text, /## User · 3/);

  // Explicit dialoguePath + manifest input is supported.
  const viaPath = readDialogueSlice({
    dialoguePath: exported.dialoguePath,
    manifest: exported.manifest,
    turn: 4,
    maxChars: 100_000,
  });
  assert.equal(viaPath.ok, true);
  assert.match(viaPath.text, /真正的第四轮答案/);

  // Range read reports both headings and the returned range.
  const range = readDialogueSlice({
    archiveRoot,
    provider: 'dsh',
    sessionId: 'literal',
    fromTurn: 2,
    toTurn: 3,
    maxChars: 100_000,
  });
  assert.equal(range.ok, true);
  assert.deepEqual(range.returnedRange, { fromTurn: 2, toTurn: 3 });
  assert.match(range.text, /## DSH · 2/);
  assert.match(range.text, /## User · 3/);
  assert.equal(range.totalTurns, 4);

  // Whole-document read truncates on demand.
  const truncated = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'literal', maxChars: 40 });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.length <= 40);
  assert.equal(truncated.totalTurns, 4);
  assert.deepEqual(truncated.returnedRange, { fromTurn: 1, toTurn: 4 });

  const missing = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'literal', turn: 99 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'TURN_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// Legacy manifest compatibility
// ---------------------------------------------------------------------------

test('a pre-integration schemaVersion 1 manifest stays readable and is upgraded on refresh', async () => {
  const archiveRoot = newRoot();
  const sessionId = 'legacy-1';
  const paths = resolveSessionPaths({ archiveRoot, provider: 'agy', sessionId });
  fs.mkdirSync(paths.dir, { recursive: true });

  const rendered = renderDialogueMarkdown({
    provider: 'agy',
    sessionId,
    title: '旧档',
    turns: [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ],
  });
  fs.writeFileSync(paths.dialoguePath, rendered.markdown, 'utf8');

  // Exactly the field set the previous exporter produced: no exporterVersion,
  // no sourceFormat, no sourceFingerprint.
  const legacyManifest = {
    schemaVersion: 1,
    provider: 'agy',
    providerLabel: 'AGY',
    sessionId,
    title: '旧档',
    workspaceRoot: null,
    sourcePath: null,
    dialoguePath: paths.dialoguePath,
    messageCount: 2,
    turnCount: 2,
    lastSourceSeq: 0,
    sourceMtimeMs: null,
    sourceSize: null,
    sourceHash: null,
    complete: true,
    sourceAvailable: false,
    turnOffsets: rendered.turnOffsets.map((offset) => ({
      turn: offset.turn,
      role: offset.role,
      heading: offset.heading,
      startLine: offset.startLine,
      endLine: offset.endLine,
      startByte: offset.startByte,
      endByte: offset.endByte,
    })),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(paths.manifestPath, `${JSON.stringify(legacyManifest, null, 2)}\n`, 'utf8');

  // Read APIs are untouched by the newer fields being absent.
  const slice = readDialogueSlice({ archiveRoot, provider: 'agy', sessionId, turn: 2, maxChars: 100_000 });
  assert.equal(slice.ok, true);
  assert.match(slice.text, /旧回答/);
  const viaManifest = readDialogueSlice({
    dialoguePath: paths.dialoguePath,
    manifest: legacyManifest,
    turn: 1,
    maxChars: 100_000,
  });
  assert.equal(viaManifest.ok, true);
  assert.deepEqual(viaManifest.returnedRange, { fromTurn: 1, toTurn: 1 });

  // A refresh upgrades the metadata without dropping a single legacy field.
  const refreshed = await exportDialogue({
    provider: 'agy',
    sessionId,
    archiveRoot,
    force: true,
    messages: [{ role: 'user', content: '新问题' }],
  });
  assert.equal(refreshed.ok, true);
  const upgraded = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
  assert.equal(upgraded.schemaVersion, 1);
  assert.equal(upgraded.exporterVersion, EXPORTER_VERSION);
  for (const key of [
    'providerLabel',
    'workspaceRoot',
    'sourcePath',
    'dialoguePath',
    'messageCount',
    'turnCount',
    'lastSourceSeq',
    'sourceMtimeMs',
    'sourceSize',
    'sourceHash',
    'complete',
    'sourceAvailable',
    'turnOffsets',
    'updatedAt',
  ]) {
    assert.ok(key in upgraded, `legacy field lost: ${key}`);
  }
  assert.equal(upgraded.turnCount, 1);
  assert.equal(upgraded.sourceFormat, null);
  assert.equal(upgraded.sourcePaths, null);
  assert.equal(typeof upgraded.sourceFingerprint, 'string');
});

// ---------------------------------------------------------------------------
// Provider trimming
// ---------------------------------------------------------------------------

test('createDialogueExporter trims providers and stays usable for a dual-end bridge', async () => {
  const archiveRoot = newRoot();
  const dual = createDialogueExporter({ providers: ['dsh', 'agy'], archiveRoot });
  assert.deepEqual(dual.providers, ['dsh', 'agy']);
  assert.equal(dual.exporterVersion, EXPORTER_VERSION);
  assert.equal(dual.hasProvider('dsh'), true);
  assert.equal(dual.hasProvider('agy'), true);
  assert.equal(dual.hasProvider('codex'), false);

  const rejected = await dual.exportDialogue({ provider: 'codex', sessionId: 'dual-1', rawText: '{}' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'UNKNOWN_PROVIDER');

  const agyExported = await dual.exportDialogue({
    provider: 'agy',
    sessionId: 'dual-1',
    title: '双端',
    rawText: jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>双端问题</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '双端回答' },
    ]),
  });
  assert.equal(agyExported.ok, true);
  assert.equal(agyExported.turnCount, 2);

  // DSH append + slice still work inside the trimmed set.
  const appended = await dual.appendDshDialogueTurn({ sessionId: 'dual-1', role: 'user', content: '增量消息', seq: 10 });
  assert.equal(appended.ok, true);
  assert.equal(appended.appended, true);
  const slice = dual.readDialogueSlice({ provider: 'dsh', sessionId: 'dual-1', turn: 1, maxChars: 1_000 });
  assert.equal(slice.ok, true);
  assert.match(slice.text, /增量消息/);
  assert.equal(
    dual.resolveDialogueLockPath({ provider: 'dsh', sessionId: 'dual-1' }),
    resolveDialogueLockPath({ archiveRoot, provider: 'dsh', sessionId: 'dual-1' }),
  );

  // Unknown names fail fast rather than silently degrading.
  assert.throws(() => createDialogueExporter({ providers: ['nope'] }), /UNKNOWN_PROVIDER/);

  // The module itself must not reach into the Codex driver.
  const moduleSource = fs.readFileSync(new URL('../dsh-plugin/lib/core/dialogue-exporter.mjs', import.meta.url), 'utf8');
  assert.equal(/codex-driver|codex-bin|lib\/drivers/.test(moduleSource), false);
  assert.match(moduleSource, /from 'node:fs'/);
  // The whole source pipeline and both lock primitives are the shared modules.
  assert.match(moduleSource, /from '\.\/dialogue-source-reader\.mjs'/);
  assert.match(moduleSource, /from '\.\/dialogue-lock\.mjs'/);
  assert.equal(/renameSync/.test(moduleSource), false);
});

// ---------------------------------------------------------------------------
// Evidence回查
// ---------------------------------------------------------------------------

test('extractEvidenceForTurn returns bounded tool evidence for one turn', () => {
  const rawText = jsonl([
    { type: 'event_msg', payload: { type: 'user_message', message: '跑一下测试' } },
    { type: 'turn_context', payload: { turn_id: 't1' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":"node --test"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: '# tests 12\n# pass 12' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '全部通过' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '再跑一次' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '仍然通过' } },
  ]);

  const evidence = extractEvidenceForTurn({ provider: 'codex', rawText, turn: 1 });
  assert.equal(evidence.ok, true);
  assert.equal(evidence.turn, 1);
  assert.equal(evidence.window.fromLine, 1);
  assert.ok(evidence.evidence.some((item) => item.includes('tool_call shell')));
  assert.ok(evidence.evidence.some((item) => item.includes('tool_result')));
  assert.ok(evidence.text.length <= DEFAULT_EVIDENCE_MAX_CHARS);
  assert.equal(evidence.truncated, false);

  // Budget is honoured.
  const bounded = extractEvidenceForTurn({ provider: 'codex', rawText, turn: 1, maxChars: 12 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.length <= 12);

  const missing = extractEvidenceForTurn({ provider: 'codex', rawText, turn: 9 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'TURN_NOT_FOUND');
  assert.equal(extractEvidenceForTurn({ provider: 'nope', rawText, turn: 1 }).ok, false);
});

// ---------------------------------------------------------------------------
// Paths, atomic writes
// ---------------------------------------------------------------------------

test('archive root precedence and safeSessionId block path traversal', () => {
  const archiveRoot = newRoot();
  const previous = process.env[ARCHIVE_DIR_ENV];
  try {
    delete process.env[ARCHIVE_DIR_ENV];
    assert.equal(resolveArchiveRoot(), path.join(os.homedir(), '.dsh', 'bridge-sessions'));

    const envRoot = path.join(archiveRoot, 'env-root');
    process.env[ARCHIVE_DIR_ENV] = envRoot;
    assert.equal(resolveArchiveRoot(), path.resolve(envRoot));

    const overrideRoot = path.join(archiveRoot, 'override-root');
    assert.equal(resolveArchiveRoot(overrideRoot), path.resolve(overrideRoot));
  } finally {
    if (previous === undefined) delete process.env[ARCHIVE_DIR_ENV];
    else process.env[ARCHIVE_DIR_ENV] = previous;
  }

  for (const hostile of ['../../etc/passwd', '..\\..\\windows\\system32', 'a/b/c', '..', '.']) {
    const safe = safeSessionId(hostile);
    assert.equal(safe.includes('..'), false, hostile);
    assert.equal(safe.includes('/'), false, hostile);
    assert.equal(safe.includes('\\'), false, hostile);
    assert.ok(safe.length > 0, hostile);
  }

  const paths = resolveSessionPaths({ archiveRoot, provider: 'agy', sessionId: '../../etc/passwd' });
  assert.equal(paths.dir, path.join(path.resolve(archiveRoot), 'agy', paths.safeSessionId));
  assert.equal(paths.dialoguePath, path.join(paths.dir, DIALOGUE_FILE));
  assert.equal(paths.manifestPath, path.join(paths.dir, MANIFEST_FILE));
  // The resolved directory stays inside the archive root.
  assert.ok(paths.dir.startsWith(path.resolve(archiveRoot) + path.sep));
  // A hostile session id can never escape the lock directory either.
  const lockPath = resolveDialogueLockPath({ archiveRoot, provider: 'agy', sessionId: '../../etc/passwd' });
  assert.ok(lockPath.startsWith(path.join(path.resolve(archiveRoot), 'agy', 'locks') + path.sep));
  assert.equal(lockPath.includes('..'), false);
});

test('archives land atomically and leave no temp files behind', async () => {
  const archiveRoot = newRoot();
  const exported = await exportDialogue({
    provider: 'agy',
    sessionId: 'atomic',
    archiveRoot,
    title: '原子落盘',
    rawText: jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>原子问题</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '原子回答' },
    ]),
  });
  assert.equal(exported.ok, true);

  const directory = path.dirname(exported.dialoguePath);
  assert.deepEqual(fs.readdirSync(directory).sort(), [DIALOGUE_FILE, MANIFEST_FILE].sort());

  const dialogue = fs.readFileSync(exported.dialoguePath, 'utf8');
  assert.ok(dialogue.endsWith('\n'));
  const bytes = fs.readFileSync(exported.dialoguePath);
  const manifest = JSON.parse(fs.readFileSync(exported.manifestPath, 'utf8'));
  for (const offset of manifest.turnOffsets) {
    assert.ok(offset.startByte >= 0);
    assert.ok(offset.endByte <= bytes.length);
    assert.ok(offset.endByte > offset.startByte);
    assert.ok(offset.startLine >= 1);
    assert.ok(offset.endLine >= offset.startLine);
  }
  // Calling again must not leave stale temp files either.
  await exportDialogue({ provider: 'agy', sessionId: 'atomic', archiveRoot, force: true, rawText: dialogue });
  assert.deepEqual(fs.readdirSync(directory).sort(), [DIALOGUE_FILE, MANIFEST_FILE].sort());
});

// ---------------------------------------------------------------------------
// Truncated slices: the exact `nextLine` / `nextTurn` resume point
// ---------------------------------------------------------------------------

/** `fromLine..toLine` of a markdown document as text, line terminators included. */
function documentText(lines, fromLine, toLine) {
  return `${lines.slice(fromLine - 1, toLine).join('\n')}\n`;
}

/** One turn's exact document text, decoded from its manifest byte range. */
function turnText(bytes, offset) {
  return bytes.subarray(offset.startByte, offset.endByte).toString('utf8');
}

test('a truncated slice reports the exact nextLine / nextTurn to resume from', () => {
  const archiveRoot = newRoot();
  const sessionId = 'cursor-exact';
  const paths = resolveSessionPaths({ archiveRoot, provider: 'dsh', sessionId });
  fs.mkdirSync(paths.dir, { recursive: true });

  const rendered = renderDialogueMarkdown({
    provider: 'dsh',
    sessionId,
    title: '续读',
    turns: [
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第二轮回答很长' },
      { role: 'user', content: '🙂emoji 与中文' },
      { role: 'assistant', content: '第四轮答案' },
    ],
  });
  fs.writeFileSync(paths.dialoguePath, rendered.markdown, 'utf8');

  const offsets = rendered.turnOffsets;
  assert.deepEqual(
    offsets.map((offset) => [offset.startLine, offset.endLine]),
    [
      [3, 4],
      [6, 7],
      [9, 10],
      [12, 13],
    ],
  );

  const manifest = { provider: 'dsh', sessionId, title: '续读', turnOffsets: offsets };
  const read = (maxChars) => readDialogueSlice({ dialoguePath: paths.dialoguePath, manifest, maxChars });

  const bytes = fs.readFileSync(paths.dialoguePath);
  const parts = offsets.map((offset) => turnText(bytes, offset));
  const docLines = rendered.markdown.split('\n');

  // Contract 1: the joined text is exactly the document text of those lines.
  const full = read(1_000_000);
  assert.equal(full.ok, true);
  assert.equal(full.truncated, false);
  assert.equal(full.text, parts.join('\n'));
  assert.equal(full.text, documentText(docLines, offsets[0].startLine, offsets[3].endLine));
  const page = (charOffset, maxChars = 5) => readDialogueSlice({ dialoguePath: paths.dialoguePath, manifest, charOffset, maxChars });
  let joined = '';
  while (joined.length < full.text.length) {
    const next = page(joined.length);
    assert.equal(next.ok, true);
    assert.ok(next.text.length > 0 && next.text.length <= 5);
    assert.equal(next.text.isWellFormed(), true);
    joined += next.text;
    assert.equal(next.nextCharOffset, next.truncated ? joined.length : undefined);
  }
  assert.equal(joined, full.text);
  const emojiOffset = full.text.indexOf('🙂');
  assert.ok(emojiOffset > 0);
  assert.equal(page(emojiOffset, 1).error, 'CHAR_BUDGET_TOO_SMALL');
  for (const bad of [-1, 1.5, '5', emojiOffset + 1, joined.length + 1]) {
    assert.equal(page(bad).error, 'INVALID_CHAR_OFFSET');
  }


  // Contract 2: an untruncated slice carries no resume point at all.
  assert.equal(Object.hasOwn(full, 'nextLine'), false);
  assert.equal(Object.hasOwn(full, 'nextTurn'), false);
  assert.equal('nextLine' in full, false);
  assert.equal('nextTurn' in full, false);
  // Exactly as many characters as the text is a complete answer, not a cut.
  const exact = read(full.text.length);
  assert.equal(exact.truncated, false);
  assert.equal(Object.hasOwn(exact, 'nextLine'), false);
  assert.equal(Object.hasOwn(exact, 'nextTurn'), false);

  // Contract 3: a cut inside a body names that line and that turn again.
  const bodyCut = parts[0].length + 1 + parts[1].indexOf('\n') + 1 + 3;
  const inBody = read(bodyCut);
  assert.equal(inBody.truncated, true);
  assert.equal(inBody.text.length, bodyCut);
  assert.equal(inBody.nextTurn, 2);
  assert.equal(inBody.nextLine, offsets[1].startLine + 1);
  assert.equal(inBody.text.endsWith('第二轮'), true);
  assert.equal(docLines[inBody.nextLine - 1], '第二轮回答很长');

  // Contract 4: a cut right after a whole line does not re-read that line.
  const afterHeading = parts[0].length + 1 + parts[1].indexOf('\n') + 1;
  const atHeadingEnd = read(afterHeading);
  assert.equal(atHeadingEnd.nextTurn, 2);
  assert.equal(atHeadingEnd.nextLine, offsets[1].startLine + 1);
  assert.equal(atHeadingEnd.text.endsWith('\n'), true);
  assert.equal(docLines[atHeadingEnd.nextLine - 1], '第二轮回答很长');

  // Contract 5: a cut exactly between two turns names the next turn, never
  // `returnedRange.toTurn + 1`; the first line not returned in full is the
  // blank separator line, so nothing is skipped on the way to turn 3.
  const betweenTurns = parts[0].length + 1 + parts[1].length;
  const atTurnEnd = read(betweenTurns);
  assert.equal(atTurnEnd.truncated, true);
  assert.equal(atTurnEnd.nextTurn, offsets[2].turn);
  assert.equal(atTurnEnd.nextLine, offsets[1].startLine + 2);
  assert.equal(docLines[atTurnEnd.nextLine - 1], '');
  assert.equal(atTurnEnd.text.endsWith('\n'), true);

  // Contract 6: a cut between an emoji's two code units still names the
  // emoji's own line, so a resume can never start inside the character.
  const splitEmoji = parts[0].length + 1 + parts[1].length + 1 + parts[2].indexOf('🙂') + 1;
  const atEmoji = read(splitEmoji);
  assert.equal(atEmoji.text.length, splitEmoji - 1);
  assert.equal(atEmoji.text.isWellFormed(), true);
  assert.equal(page(atEmoji.nextCharOffset, 2).text, '🙂');
  assert.equal(atEmoji.nextTurn, 3);
  assert.equal(atEmoji.nextLine, offsets[2].startLine + 1);
  assert.equal(docLines[atEmoji.nextLine - 1], '🙂emoji 与中文');

  // Contract 7: at every single cut point the tail is a suffix of the document
  // text from `nextLine` (nothing skipped) and at most the partially returned
  // line is re-read; both cursors only move forward.
  let previousLine = 0;
  let previousTurn = 0;
  for (let limit = 1; limit < full.text.length; limit += 1) {
    const slice = read(limit);
    assert.equal(slice.truncated, true, `limit ${limit}`);
    assert.equal(slice.text.length, limit === splitEmoji ? limit - 1 : limit, `limit ${limit}`);
    assert.equal(Number.isInteger(slice.nextLine), true, `limit ${limit}`);
    assert.equal(Number.isInteger(slice.nextTurn), true, `limit ${limit}`);
    assert.ok(slice.nextLine >= 1, `limit ${limit}`);
    assert.ok(slice.nextTurn >= 1 && slice.nextTurn <= offsets.length, `limit ${limit}`);
    assert.ok(slice.nextLine >= previousLine, `limit ${limit}: nextLine must advance`);
    assert.ok(slice.nextTurn >= previousTurn, `limit ${limit}: nextTurn must advance`);
    previousLine = slice.nextLine;
    previousTurn = slice.nextTurn;

    const tail = full.text.slice(slice.nextCharOffset);
    const resumeText = documentText(docLines, slice.nextLine, offsets[3].endLine);
    assert.ok(resumeText.endsWith(tail), `limit ${limit}: the tail must survive from nextLine`);
    const reRead = resumeText.length - tail.length;
    assert.ok(reRead >= 0, `limit ${limit}`);
    assert.ok(
      reRead <= docLines[slice.nextLine - 1].length + 1,
      `limit ${limit}: re-read at most the partially returned line`,
    );
  }
});

test('the default 12k budget truncates and still reports a resume point', () => {
  const archiveRoot = newRoot();
  const sessionId = 'cursor-default';
  const paths = resolveSessionPaths({ archiveRoot, provider: 'dsh', sessionId });
  fs.mkdirSync(paths.dir, { recursive: true });

  const rendered = renderDialogueMarkdown({
    provider: 'dsh',
    sessionId,
    title: '长文',
    turns: [{ role: 'user', content: '字'.repeat(13_000) }],
  });
  fs.writeFileSync(paths.dialoguePath, rendered.markdown, 'utf8');

  const read = (maxChars) =>
    readDialogueSlice({
      dialoguePath: paths.dialoguePath,
      manifest: { provider: 'dsh', sessionId, turnOffsets: rendered.turnOffsets },
      maxChars,
    });

  assert.equal(DEFAULT_SLICE_MAX_CHARS, 12_000);
  const slice = readDialogueSlice({
    dialoguePath: paths.dialoguePath,
    manifest: { provider: 'dsh', sessionId, turnOffsets: rendered.turnOffsets },
  });
  assert.equal(slice.ok, true);
  assert.equal(slice.maxChars, 12_000);
  assert.equal(slice.truncated, true);
  assert.equal(slice.text.length, 12_000);
  // One turn only: the cut turn is named again (`1`), never `2`.
  assert.equal(slice.nextTurn, 1);
  assert.equal(slice.nextLine, rendered.turnOffsets[0].startLine + 1);

  const docLines = rendered.markdown.split('\n');
  const tail = read(1_000_000).text.slice(slice.text.length);
  assert.ok(documentText(docLines, slice.nextLine, rendered.lineCount).endsWith(tail));
});
