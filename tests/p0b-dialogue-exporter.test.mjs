/**
 * P0-B dialogue exporter test suite (Wave 1 / C2-dialogue-exporter).
 *
 * Covers the contracts that make the archived dialogue trustworthy:
 *   - AGY JSONL noise filtering (`SYSTEM_MESSAGE`, empty `PLANNER_RESPONSE`,
 *     `tool_calls`, malformed lines);
 *   - Codex extraction, host-injection exclusion and streaming/duplicate merge;
 *   - DSH extraction plus live appends beyond `CONTEXT_MESSAGE_LIMIT = 50`;
 *   - mtime/size cache reuse and deterministic refresh;
 *   - offset-exact slicing when a body literally contains `## User · 2`;
 *   - provider trimming via `createDialogueExporter({ providers: [...] })`;
 *   - bounded `extractEvidenceForTurn` output.
 *
 * Everything runs in `os.tmpdir()`; no child process, no network, no model.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ARCHIVE_DIR_ENV,
  DEFAULT_EVIDENCE_MAX_CHARS,
  DIALOGUE_FILE,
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
  resolveSessionPaths,
  safeSessionId,
} from '../dsh-plugin/lib/core/dialogue-exporter.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p0b-dialogue-'));
let caseCounter = 0;

/** Fresh isolated archive root for one test case. */
function newRoot() {
  caseCounter += 1;
  const dir = path.join(sandboxRoot, `case-${caseCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Join JSON records into a JSONL transcript. */
function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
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

test('appendDshDialogueTurn keeps every turn past CONTEXT_MESSAGE_LIMIT (50)', () => {
  const archiveRoot = newRoot();
  const workspaceRoot = 'E:/repo';

  for (let index = 0; index < 30; index += 1) {
    const user = appendDshDialogueTurn({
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
    const assistant = appendDshDialogueTurn({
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
  // 60 > 55: nothing was window-trimmed.
  assert.match(fs.readFileSync(paths.dialoguePath, 'utf8'), /回答 29/);

  const lastTurn = readDialogueSlice({ archiveRoot, provider: 'dsh', sessionId: 'long', turn: 60, maxChars: 100_000 });
  assert.equal(lastTurn.ok, true);
  assert.match(lastTurn.text, /## DSH · 60/);
  assert.match(lastTurn.text, /回答 29/);
  assert.equal(lastTurn.totalTurns, 60);

  // Repeating the last seq is an idempotent no-op.
  const duplicate = appendDshDialogueTurn({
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
  assert.equal(appendDshDialogueTurn({ archiveRoot, sessionId: 'long', role: 'system', content: 'x' }).ok, false);
  assert.equal(appendDshDialogueTurn({ archiveRoot, sessionId: 'long', role: 'user', content: '   ' }).ok, false);
});

// ---------------------------------------------------------------------------
// Cache reuse + refresh
// ---------------------------------------------------------------------------

test('exportDialogue reuses an unchanged archive and refreshes after the source grows', () => {
  const archiveRoot = newRoot();
  const sourcePath = path.join(archiveRoot, 'agy-transcript.jsonl');
  fs.writeFileSync(
    sourcePath,
    jsonl([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第一问</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第一答' },
    ]),
  );

  const first = exportDialogue({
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
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(manifest.provider, 'agy');
  assert.equal(manifest.sessionId, 'cache-1');
  assert.equal(manifest.title, '缓存测试');
  assert.equal(manifest.complete, true);
  assert.equal(manifest.sourceAvailable, true);
  assert.equal(manifest.sourceSize, fs.statSync(sourcePath).size);
  assert.equal(manifest.dialoguePath, first.dialoguePath);
  assert.ok(Array.isArray(manifest.turnOffsets) && manifest.turnOffsets.length === 2);

  // Unchanged source: no rewrite at all.
  const dialogueBefore = fs.readFileSync(first.dialoguePath, 'utf8');
  const manifestBefore = fs.readFileSync(first.manifestPath, 'utf8');
  const second = exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(fs.readFileSync(first.dialoguePath, 'utf8'), dialogueBefore);
  assert.equal(fs.readFileSync(first.manifestPath, 'utf8'), manifestBefore);

  // Source grows: deterministic re-extraction.
  fs.appendFileSync(
    sourcePath,
    jsonl([{ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>第二问</USER_REQUEST>' }]),
  );
  const third = exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(third.ok, true);
  assert.equal(third.reused, false);
  assert.equal(third.turnCount, 3);
  assert.match(fs.readFileSync(third.dialoguePath, 'utf8'), /第二问/);

  // `force` always re-extracts, even when the source is unchanged.
  const forced = exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.reused, false);

  // Missing source degrades to the cached archive instead of losing it.
  fs.rmSync(sourcePath);
  const degraded = exportDialogue({ provider: 'agy', sessionId: 'cache-1', sourcePath, archiveRoot });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.reused, true);
  assert.equal(degraded.reason, 'SOURCE_MISSING');
});

// ---------------------------------------------------------------------------
// Offset-exact slicing
// ---------------------------------------------------------------------------

test('turnOffsets slicing never mis-slices a body containing "## User · 2"', () => {
  const archiveRoot = newRoot();
  const turns = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '示例原文：\n\n## User · 2\n\n上面这行只是被引用的旧对话片段。' },
    { role: 'user', content: '真正的第三轮问题' },
    { role: 'assistant', content: '真正的第四轮答案' },
  ];

  const exported = exportDialogue({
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
// Provider trimming
// ---------------------------------------------------------------------------

test('createDialogueExporter trims providers and stays usable for a dual-end bridge', () => {
  const archiveRoot = newRoot();
  const dual = createDialogueExporter({ providers: ['dsh', 'agy'], archiveRoot });
  assert.deepEqual(dual.providers, ['dsh', 'agy']);
  assert.equal(dual.hasProvider('dsh'), true);
  assert.equal(dual.hasProvider('agy'), true);
  assert.equal(dual.hasProvider('codex'), false);

  const rejected = dual.exportDialogue({ provider: 'codex', sessionId: 'dual-1', rawText: '{}' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'UNKNOWN_PROVIDER');

  const agyExported = dual.exportDialogue({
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
  const appended = dual.appendDshDialogueTurn({ sessionId: 'dual-1', role: 'user', content: '增量消息', seq: 10 });
  assert.equal(appended.ok, true);
  assert.equal(appended.appended, true);
  const slice = dual.readDialogueSlice({ provider: 'dsh', sessionId: 'dual-1', turn: 1, maxChars: 1_000 });
  assert.equal(slice.ok, true);
  assert.match(slice.text, /增量消息/);

  // Unknown names fail fast rather than silently degrading.
  assert.throws(() => createDialogueExporter({ providers: ['nope'] }), /UNKNOWN_PROVIDER/);

  // The module itself must not reach into the Codex driver.
  const moduleSource = fs.readFileSync(new URL('../dsh-plugin/lib/core/dialogue-exporter.mjs', import.meta.url), 'utf8');
  assert.equal(/codex-driver|codex-bin|lib\/drivers/.test(moduleSource), false);
  assert.match(moduleSource, /from 'node:fs'/);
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
});

test('archives land atomically and leave no temp files behind', () => {
  const archiveRoot = newRoot();
  const exported = exportDialogue({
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
  exportDialogue({ provider: 'agy', sessionId: 'atomic', archiveRoot, force: true, rawText: dialogue });
  assert.deepEqual(fs.readdirSync(directory).sort(), [DIALOGUE_FILE, MANIFEST_FILE].sort());
});
