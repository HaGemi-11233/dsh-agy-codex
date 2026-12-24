/**
 * Step 2 Chunk B acceptance tests:
 *   1. AGY PostInvocation incremental byte-offset cursor (`[601]`)
 *   2. read-guard measureLineRangeBytes single-pass early termination (`[08]`)
 *
 * Pure in-process tests (temp files only), safe for the workspace sandbox.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { processPostInvocation } from '../clients/agy-plugin/bin/hook-post-invocation.mjs';
import {
  buildPostInvocationMarkdown,
} from '../clients/agy-plugin/bin/lib/token-usage-format.mjs';
import {
  evaluateReadFileGuard,
  measureLineRangeBytes,
} from '../clients/agy-plugin/bin/read-guard.mjs';

function makeTempDir(t, prefix = 'dsh-p2-b-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function planner(overrides = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    tool_calls: [],
    ...overrides,
  };
}

function userInput(content = 'hi') {
  return { type: 'USER_INPUT', content };
}

function toJsonl(events) {
  return `${events.map((event) => (
    typeof event === 'string' ? event : JSON.stringify(event)
  )).join('\n')}\n`;
}

function expectedResultForText(transcriptText, initialNumSteps, mode = undefined) {
  const markdown = buildPostInvocationMarkdown({
    transcriptText,
    initialNumSteps,
    mode,
  });
  if (!markdown) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
    terminationBehavior: '',
  };
}

function expectedResult(transcriptPath, initialNumSteps, mode = undefined) {
  const transcriptText = fs.readFileSync(transcriptPath, 'utf8');
  return expectedResultForText(transcriptText, initialNumSteps, mode);
}

function readOnlyCursor(cursorDir) {
  const names = fs.readdirSync(cursorDir).filter((name) => name.endsWith('.json'));
  assert.equal(names.length, 1, `expected exactly one cursor file, got: ${names.join(', ')}`);
  const cursorPath = path.join(cursorDir, names[0]);
  return {
    cursorPath,
    raw: fs.readFileSync(cursorPath, 'utf8'),
    parsed: JSON.parse(fs.readFileSync(cursorPath, 'utf8')),
  };
}

function assertByteIdentical(actual, expected, message) {
  assert.equal(
    JSON.stringify(actual),
    JSON.stringify(expected),
    message || 'response must be byte-identical to full parse',
  );
}

/* ------------------------------------------------------------------ *
 * 1. PostInvocation incremental cursor
 * ------------------------------------------------------------------ */

test('processPostInvocation 增量游标随追加推进，输出与全量解析完全一致', (t) => {
  const dir = makeTempDir(t, 'dsh-p2-cursor-');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const cursorDir = path.join(dir, 'cursors');
  const env = { DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: cursorDir };

  const initialEvents = [
    userInput('hello'),
    planner({
      step_index: 1,
      cache_read_tokens: 1000,
      input_tokens: 100,
      output_tokens: 20,
      tool_calls: [],
      content: 'first visible answer',
    }),
  ];
  const initialText = toJsonl(initialEvents);
  fs.writeFileSync(transcriptPath, initialText, 'utf8');

  const payload = { transcriptPath, initialNumSteps: 1 };
  const first = processPostInvocation(payload, env);
  const firstExpected = expectedResult(transcriptPath, 1);
  assertByteIdentical(first, firstExpected);
  assert.ok(first.injectSteps, 'initial call should inject markdown');
  assertByteIdentical(
    first,
    processPostInvocation(payload, { DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off' }),
  );

  const initialCursor = readOnlyCursor(cursorDir).parsed;
  assert.equal(initialCursor.version, 1);
  assert.equal(initialCursor.path, transcriptPath);
  assert.equal(initialCursor.size, Buffer.byteLength(initialText, 'utf8'));
  assert.equal(initialCursor.offset, initialCursor.size);
  assert.equal(initialCursor.lineCount, 2);
  assert.equal(initialCursor.entries.length, 2);
  assert.deepEqual(initialCursor.entries.map((entry) => entry.kind), ['user', 'planner']);
  assert.ok(
    !readOnlyCursor(cursorDir).raw.includes('first visible answer'),
    'cursor must not persist raw transcript content',
  );

  // Append two more steps, including a tool-call step and a final visible step.
  const appendedEvents = [
    planner({
      step_index: 2,
      cache_read_tokens: 2000,
      input_tokens: 50,
      output_tokens: 30,
      tool_calls: [{ name: 'read_file' }],
      content: 'working',
    }),
    planner({
      step_index: 3,
      cache_read_tokens: 3000,
      input_tokens: 200,
      output_tokens: 80,
      tool_calls: [],
      content: 'final answer',
    }),
  ];
  fs.appendFileSync(transcriptPath, toJsonl(appendedEvents), 'utf8');

  const second = processPostInvocation(payload, env);
  assertByteIdentical(second, expectedResult(transcriptPath, 1));
  assertByteIdentical(
    second,
    processPostInvocation(payload, { DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off' }),
  );

  const advanced = readOnlyCursor(cursorDir).parsed;
  assert.equal(advanced.offset, fs.statSync(transcriptPath).size);
  assert.equal(advanced.lineCount, 4);
  assert.equal(advanced.entries.length, 4);
  assert.equal(advanced.entries[2].kind, 'planner');
  assert.equal(advanced.entries[2].stepIndex, 2);
  assert.equal(advanced.entries[2].isFinal, false);
  assert.equal(advanced.entries[3].stepIndex, 3);
  assert.equal(advanced.entries[3].isFinal, true);

  // Mode variants on the unchanged file must also stay byte-identical.
  for (const mode of ['turn', 'step', 'both', 'off']) {
    const modeEnv = { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: mode };
    const actual = processPostInvocation(payload, modeEnv);
    const expected = expectedResult(transcriptPath, 1, mode);
    assertByteIdentical(actual, expected, `mode=${mode} mismatch`);
  }
});

test('半行写入只消费完整行，后续补齐不丢数据', (t) => {
  const dir = makeTempDir(t, 'dsh-p2-half-');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const cursorDir = path.join(dir, 'cursors');
  const env = { DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: cursorDir };

  fs.writeFileSync(transcriptPath, toJsonl([
    userInput('q'),
    planner({
      step_index: 1,
      cache_read_tokens: 100,
      input_tokens: 10,
      output_tokens: 5,
      tool_calls: [],
      content: 'a1',
    }),
  ]), 'utf8');

  const payload = { transcriptPath, initialNumSteps: 1 };
  processPostInvocation(payload, env);
  const before = readOnlyCursor(cursorDir).parsed;
  const offsetBefore = before.offset;

  const newEvent = planner({
    step_index: 2,
    cache_read_tokens: 400,
    input_tokens: 40,
    output_tokens: 15,
    tool_calls: [],
    content: 'a2',
  });
  const serialized = JSON.stringify(newEvent);
  const splitAt = Math.floor(serialized.length / 2);
  const halfLine = serialized.slice(0, splitAt);

  fs.appendFileSync(transcriptPath, halfLine, 'utf8');
  const whileHalf = processPostInvocation(payload, env);
  assertByteIdentical(whileHalf, expectedResult(transcriptPath, 1));
  const during = readOnlyCursor(cursorDir).parsed;
  assert.equal(
    during.offset,
    offsetBefore,
    'cursor offset must stay at the last complete newline while a half line is pending',
  );

  fs.appendFileSync(transcriptPath, `${serialized.slice(splitAt)}\n`, 'utf8');
  const afterComplete = processPostInvocation(payload, env);
  assertByteIdentical(afterComplete, expectedResult(transcriptPath, 1));
  const completed = readOnlyCursor(cursorDir).parsed;
  assert.equal(completed.offset, fs.statSync(transcriptPath).size);
  assert.equal(completed.entries.length, 3);
  assert.equal(completed.entries[2].stepIndex, 2);
});

test('文件截断重写与游标损坏时自动回退重建', (t) => {
  const dir = makeTempDir(t, 'dsh-p2-fallback-');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const cursorDir = path.join(dir, 'cursors');
  const env = { DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: cursorDir };

  const largeText = toJsonl([
    userInput('old'),
    planner({ step_index: 1, cache_read_tokens: 900, input_tokens: 90, output_tokens: 9 }),
    planner({ step_index: 2, cache_read_tokens: 900, input_tokens: 90, output_tokens: 9 }),
    planner({ step_index: 3, cache_read_tokens: 900, input_tokens: 90, output_tokens: 9 }),
  ]);
  fs.writeFileSync(transcriptPath, largeText, 'utf8');
  const payload = { transcriptPath, initialNumSteps: 1 };
  processPostInvocation(payload, env);
  const oldCursor = readOnlyCursor(cursorDir);
  assert.ok(oldCursor.parsed.offset > 0);

  // Truncate/rewrite to a much smaller file.
  const rewrittenText = toJsonl([
    userInput('new'),
    planner({
      step_index: 1,
      cache_read_tokens: 50,
      input_tokens: 5,
      output_tokens: 2,
      tool_calls: [],
      content: 'rewritten answer',
    }),
  ]);
  assert.ok(Buffer.byteLength(rewrittenText) < oldCursor.parsed.offset);
  fs.writeFileSync(transcriptPath, rewrittenText, 'utf8');

  const afterRewrite = processPostInvocation(payload, env);
  assertByteIdentical(afterRewrite, expectedResult(transcriptPath, 1));
  const rebuilt = readOnlyCursor(cursorDir).parsed;
  assert.equal(rebuilt.offset, Buffer.byteLength(rewrittenText));
  assert.equal(rebuilt.entries.length, 2);
  assert.equal(rebuilt.entries[1].stepIndex, 1);

  // Appending after rebuild continues incrementally and matches full parse.
  fs.appendFileSync(transcriptPath, toJsonl([
    planner({
      step_index: 2,
      cache_read_tokens: 70,
      input_tokens: 7,
      output_tokens: 3,
      tool_calls: [],
      content: 'after rewrite',
    }),
  ]), 'utf8');
  const afterAppend = processPostInvocation(payload, env);
  assertByteIdentical(afterAppend, expectedResult(transcriptPath, 1));
  assert.equal(readOnlyCursor(cursorDir).parsed.offset, fs.statSync(transcriptPath).size);

  // Corrupt the cursor file: must fail open to full parse and rewrite a valid cursor.
  fs.writeFileSync(oldCursor.cursorPath, '{not valid json', 'utf8');
  const afterCorrupt = processPostInvocation(payload, env);
  assertByteIdentical(afterCorrupt, expectedResult(transcriptPath, 1));
  const healed = readOnlyCursor(cursorDir).parsed;
  assert.equal(healed.version, 1);
  assert.equal(healed.path, transcriptPath);
  assert.equal(healed.offset, fs.statSync(transcriptPath).size);
  assert.equal(healed.entries.length, 3);
});

test('DSH_BRIDGE_POST_INVOCATION_CURSOR=off 回退全量读取且不写游标', (t) => {
  const dir = makeTempDir(t, 'dsh-p2-off-');
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  const cursorDir = path.join(dir, 'cursors');
  fs.writeFileSync(transcriptPath, toJsonl([
    userInput('x'),
    planner({
      step_index: 1,
      cache_read_tokens: 10,
      input_tokens: 2,
      output_tokens: 1,
      tool_calls: [],
      content: 'ok',
    }),
  ]), 'utf8');

  const env = {
    DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off',
    DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: cursorDir,
  };
  const payload = { transcriptPath, initialNumSteps: 1 };
  const actual = processPostInvocation(payload, env);
  assertByteIdentical(actual, expectedResult(transcriptPath, 1));
  assert.equal(fs.existsSync(cursorDir), false);
});

/* ------------------------------------------------------------------ *
 * 2. read-guard measureLineRangeBytes
 * ------------------------------------------------------------------ */

test('measureLineRangeBytes 边界行为完整且与全量扫描一致', () => {
  const buffer = Buffer.from('alpha\nbeta\ngamma', 'utf8'); // 6 + 5 + 5 = 16 bytes
  assert.equal(buffer.length, 16);

  assert.equal(measureLineRangeBytes(buffer, 1, 1), 6);
  assert.equal(measureLineRangeBytes(buffer, 2, 2), 5);
  assert.equal(measureLineRangeBytes(buffer, 3, 3), 5); // no trailing newline
  assert.equal(measureLineRangeBytes(buffer, 1, 3), 16);
  assert.equal(measureLineRangeBytes(buffer, 2, 3), 10);
  assert.equal(measureLineRangeBytes(buffer, 1, Infinity), 16);
  assert.equal(measureLineRangeBytes(buffer, 2, Infinity), 10);
  assert.equal(measureLineRangeBytes(buffer, 3, Infinity), 5);
  assert.equal(measureLineRangeBytes(buffer, 4, Infinity), 0); // startLine > totalLines
  assert.equal(measureLineRangeBytes(buffer, 4, 4), 0);
  assert.equal(measureLineRangeBytes(buffer, 3, 2), 0); // endLine < startLine
  assert.equal(measureLineRangeBytes(buffer, 1, 4), 16); // endLine clamped to totalLines
  assert.equal(measureLineRangeBytes(buffer, 2, 99), 10);

  const trailingNewline = Buffer.from('a\nb\n', 'utf8'); // lines: "a\n", "b\n", ""
  assert.equal(measureLineRangeBytes(trailingNewline, 1, 1), 2);
  assert.equal(measureLineRangeBytes(trailingNewline, 2, 2), 2);
  assert.equal(measureLineRangeBytes(trailingNewline, 2, 3), 2);
  assert.equal(measureLineRangeBytes(trailingNewline, 3, 3), 0);
  assert.equal(measureLineRangeBytes(trailingNewline, 3, Infinity), 0);
  assert.equal(measureLineRangeBytes(trailingNewline, 4, Infinity), 0);

  const empty = Buffer.alloc(0);
  assert.equal(measureLineRangeBytes(empty, 1, 1), 0);
  assert.equal(measureLineRangeBytes(empty, 1, Infinity), 0);
  assert.equal(measureLineRangeBytes(empty, 2, Infinity), 0);
  assert.equal(measureLineRangeBytes(empty, 2, 1), 0);
});

test('1MB+ 大文件仅读取前几行时字节计算精确且不越界', (t) => {
  const line = `${'x'.repeat(1023)}\n`;
  const lineBytes = Buffer.byteLength(line, 'utf8');
  assert.equal(lineBytes, 1024);
  const totalLines = 1200;
  const bigContent = line.repeat(totalLines);
  const bigBuffer = Buffer.from(bigContent, 'utf8');
  assert.ok(bigBuffer.length > 1024 * 1024, 'fixture must exceed 1MB');

  assert.equal(measureLineRangeBytes(bigBuffer, 1, 1), 1024);
  assert.equal(measureLineRangeBytes(bigBuffer, 1, 5), 5120);
  assert.equal(measureLineRangeBytes(bigBuffer, 2, 4), 3072);
  assert.equal(measureLineRangeBytes(bigBuffer, 500, 502), 3072);
  assert.equal(
    measureLineRangeBytes(bigBuffer, totalLines, totalLines),
    1024,
  );
  assert.equal(
    measureLineRangeBytes(bigBuffer, totalLines - 1, Infinity),
    2048,
  );
  assert.equal(
    measureLineRangeBytes(bigBuffer, totalLines + 1, totalLines + 1),
    0,
  );
  assert.equal(
    measureLineRangeBytes(bigBuffer, totalLines + 2, Infinity),
    0,
  );

  // Public guard path over a real 1.2MB file.
  const dir = makeTempDir(t, 'dsh-p2-big-');
  const filePath = path.join(dir, 'big.txt');
  fs.writeFileSync(filePath, bigContent, 'utf8');
  const baseEnv = {
    DSH_BRIDGE_HOOK_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_DEDUP: 'off',
  };

  const allow = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 1, EndLine: 5 } },
    { ...baseEnv, DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '5120' },
  );
  assert.equal(allow.decision, 'allow');
  assert.equal(allow.action, 'allow_ranged');

  const denyExact = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 1, EndLine: 5 } },
    { ...baseEnv, DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '5119' },
  );
  assert.equal(denyExact.decision, 'deny');
  assert.equal(denyExact.action, 'deny_ranged_oversize');
  assert.equal(denyExact.bytes, 5120);
  assert.match(denyExact.reason, /5120 字节/);

  const denyTail = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 1199, EndLine: 1200 } },
    { ...baseEnv, DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '2000' },
  );
  assert.equal(denyTail.decision, 'deny');
  assert.equal(denyTail.action, 'deny_ranged_oversize');
  assert.equal(denyTail.bytes, 2048);

  const outOfRange = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 5000, EndLine: 5002 } },
    { ...baseEnv, DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES: '1' },
  );
  assert.equal(outOfRange.decision, 'allow');
  assert.equal(outOfRange.action, 'allow_ranged');
});

test('read-guard 阈值对齐：200 行分段 >16KB 但 <=46KB 放行，仅 StartLine 按整读', (t) => {
  const dir = makeTempDir(t, 'dsh-p2-range-');
  const filePath = path.join(dir, 'segmented.txt');
  // 1200 行 * 230 字节；200 行 = 46000 字节（>16KB 旧阈值，<=46KB 新上限）。
  const content = `${'s'.repeat(229)}\n`.repeat(1200);
  fs.writeFileSync(filePath, content, 'utf8');
  const env = {
    DSH_BRIDGE_HOOK_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_DEDUP: 'off',
  };

  const segmented = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 1, EndLine: 200 } },
    env,
  );
  assert.equal(segmented.decision, 'allow');
  assert.equal(segmented.action, 'allow_ranged');
  assert.equal(segmented.rangedSpan, 200);

  // 只传 StartLine:1 无 EndLine 视为整读：文件 276KB >46KB 被整读拦截。
  const startOnly = evaluateReadFileGuard(
    { name: 'read_file', args: { Path: filePath, StartLine: 1 } },
    env,
  );
  assert.equal(startOnly.decision, 'deny');
  assert.equal(startOnly.action, 'deny');
  assert.ok(startOnly.reason.includes('quick_outline'));
  assert.ok(startOnly.reason.includes('batch_search'));
});
