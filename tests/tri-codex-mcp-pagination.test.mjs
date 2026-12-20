/**
 * P0 [201]: Codex 薄客户端消息分页与单条超限 offset 续读。
 *
 * 覆盖：
 *   - 多条消息分页时，游标只推进到本次已完整返回的消息（不跳到被截断/未返回消息的 seq，
 *     也不被 completed/nextSeq 提前跳过）；
 *   - 单条消息本身超过字符上限时，按字符 offset 分段续读，拼接后与原文完全一致，
 *     未读完前不推进该消息游标，读完后才推进；
 *   - 服务端 maxMessageChars 截断（truncated + originalChars）的消息同样可 offset 续读；
 *   - 边界空页：空 messages、续读目标缺失、offset 位于消息末尾。
 *
 * 纯单文件单测，不引入 child_process，可按约束运行：
 *   node --test --test-isolation=none tests/tri-codex-mcp-pagination.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEconomyState,
  paginateMessagePayload,
  recordBatchDeliveredCursors,
  recordDeliveredCursor,
} from '../clients/codex-plugin/bin/lib/economy-guard.mjs';

test('多条消息分页：游标只推进到已完整返回的消息', () => {
  const messages = [
    { seq: 1, role: 'assistant', text: `m1-${'a'.repeat(120)}` },
    { seq: 2, role: 'assistant', text: `m2-${'b'.repeat(120)}` },
    { seq: 3, role: 'assistant', text: `m3-${'c'.repeat(120)}` },
    { seq: 4, role: 'assistant', text: `m4-${'d'.repeat(120)}` },
  ];
  const payload = {
    ok: true,
    sessionId: 'sess-multi',
    status: 'completed',
    nextSeq: 99,
    lastSeq: 120,
    messages,
  };

  // 预算刚好容纳前两条完整消息，第三条放不下。
  const twoMessages = { ...payload, messages: messages.slice(0, 2) };
  const maxChars = JSON.stringify(twoMessages).length + 8;

  const page = paginateMessagePayload(payload, { maxChars });
  assert.equal(page.truncated, true, 'the page dropped later messages');
  assert.ok(JSON.stringify(page.payload).length <= maxChars, 'serialized page respects maxChars');
  assert.deepEqual(
    page.payload.messages.map((message) => message.seq),
    [1, 2],
    'only complete messages fit on this page',
  );
  assert.deepEqual(
    page.delivered.messages.map((message) => message.seq),
    [1, 2],
    'delivered cursor payload only contains complete messages',
  );
  assert.equal(page.delivered.status, undefined, 'delivered payload must not carry completed status');
  assert.equal(page.delivered.nextSeq, undefined, 'delivered payload must not jump through nextSeq');
  assert.equal(page.pending, null, 'no single-message split was needed');

  const state = createEconomyState();
  state.cursors.set('sess-multi', 0);
  recordDeliveredCursor(state, 'sess-multi', page.delivered);
  assert.equal(state.cursors.get('sess-multi'), 2, 'cursor stops at the last fully returned message');

  // 下一次请求从 seq=2 起取回剩余消息（3、4），游标才能推进到 4。
  const nextPayload = { ...payload, messages: messages.slice(2) };
  const nextPage = paginateMessagePayload(nextPayload, { maxChars });
  assert.equal(nextPage.truncated, false);
  assert.deepEqual(
    nextPage.payload.messages.map((message) => message.seq),
    [3, 4],
  );
  recordDeliveredCursor(state, 'sess-multi', nextPage.delivered);
  assert.equal(state.cursors.get('sess-multi'), 4, 'cursor advances once the rest is delivered');
});

test('单条超限消息：分段 offset 续读，拼接后完整还原且读完才推进游标', () => {
  const originalText = '0123456789abcdef\n"quoted"\\slash '.repeat(60);
  const message = { seq: 7, role: 'assistant', text: originalText };
  const payload = { ok: true, sessionId: 'sess-big', messages: [message] };
  const maxChars = 420;

  const state = createEconomyState();
  state.cursors.set('sess-big', 6);

  let offset = 0;
  let assembled = '';
  let pages = 0;
  let completedPage = null;

  while (pages < 50) {
    pages += 1;
    const page = paginateMessagePayload(payload, {
      maxChars,
      messageSeq: 7,
      offset,
    });
    assert.ok(JSON.stringify(page.payload).length <= maxChars, `page ${pages} respects maxChars`);
    assert.equal(page.payload.messages.length, 1);
    const pageMessage = page.payload.messages[0];
    assert.equal(pageMessage.seq, 7);
    assert.equal(pageMessage.originalChars, originalText.length);
    assert.equal(pageMessage.offset, offset);
    assembled += pageMessage.text;

    if (page.truncated) {
      assert.ok(pageMessage.text.length > 0, 'each chunk makes progress');
      assert.equal(pageMessage.truncated, true);
      assert.equal(pageMessage.nextOffset, offset + pageMessage.text.length);
      assert.ok(page.pending, 'pending continuation metadata is reported');
      assert.equal(page.pending.seq, 7);
      assert.equal(page.pending.nextOffset, pageMessage.nextOffset);
      assert.equal(page.pending.originalChars, originalText.length);

      recordDeliveredCursor(state, 'sess-big', page.delivered);
      assert.equal(state.cursors.get('sess-big'), 6, 'cursor must not advance past a partial message');

      offset = page.pending.nextOffset;
      continue;
    }

    completedPage = page;
    break;
  }

  assert.ok(pages > 1, 'the oversized message was split into multiple offset pages');
  assert.ok(pages < 50, 'continuation converges');
  assert.ok(completedPage, 'continuation reaches a complete page');
  assert.equal(assembled, originalText, 'concatenated chunks equal the original message text');
  assert.equal(completedPage.payload.messages[0].text, originalText.slice(offset));
  assert.equal(completedPage.payload.messages[0].nextOffset, undefined);
  assert.equal(completedPage.pending, null);

  recordDeliveredCursor(state, 'sess-big', completedPage.delivered);
  assert.equal(state.cursors.get('sess-big'), 7, 'cursor advances once the whole message is read');
});

test('服务端 maxMessageChars 摘要截断也可 offset 续读', () => {
  const fullText = 'S'.repeat(900);
  const head = fullText.slice(0, 200);
  const cappedPayload = {
    ok: true,
    sessionId: 'sess-cap',
    messages: [
      {
        seq: 9,
        role: 'assistant',
        text: `${head}…[truncated]`,
        truncated: true,
        originalChars: fullText.length,
      },
    ],
  };

  const first = paginateMessagePayload(cappedPayload, { maxChars: 1000 });
  assert.equal(first.truncated, true);
  const firstMessage = first.payload.messages[0];
  assert.equal(firstMessage.text, head, 'server truncation suffix is normalized away');
  assert.equal(firstMessage.offset, 0);
  assert.equal(firstMessage.nextOffset, head.length);
  assert.equal(firstMessage.originalChars, fullText.length);
  assert.equal(first.pending.offset, 0);
  assert.equal(first.pending.nextOffset, head.length);

  const state = createEconomyState();
  recordDeliveredCursor(state, 'sess-cap', first.delivered);
  assert.equal(state.cursors.has('sess-cap'), false, 'summary head must not advance cursor');

  // 续读时客户端会去掉 maxMessageChars，服务端返回全文。
  const fullPayload = {
    ok: true,
    sessionId: 'sess-cap',
    messages: [{ seq: 9, role: 'assistant', text: fullText }],
  };
  const second = paginateMessagePayload(fullPayload, {
    maxChars: 1000,
    messageSeq: 9,
    offset: first.pending.nextOffset,
  });
  assert.equal(second.truncated, false);
  assert.equal(firstMessage.text + second.payload.messages[0].text, fullText);
  recordDeliveredCursor(state, 'sess-cap', second.delivered);
  assert.equal(state.cursors.get('sess-cap'), 9);
});

test('边界空页：空 messages、续读目标缺失、offset 位于末尾均安全收敛', () => {
  const state = createEconomyState();
  state.cursors.set('sess-empty', 5);

  const empty = paginateMessagePayload(
    { ok: true, sessionId: 'sess-empty', messages: [] },
    { maxChars: 500 },
  );
  assert.equal(empty.empty, true);
  assert.equal(empty.truncated, false);
  assert.equal(empty.pending, null);
  assert.deepEqual(empty.payload.messages, []);
  recordDeliveredCursor(state, 'sess-empty', empty.delivered);
  assert.equal(state.cursors.get('sess-empty'), 5, 'empty page never moves the cursor');

  const missing = paginateMessagePayload(
    { ok: true, sessionId: 'sess-empty', messages: [{ seq: 6, text: 'x' }] },
    { maxChars: 500, messageSeq: 999, offset: 10 },
  );
  assert.equal(missing.empty, true);
  assert.equal(missing.missingTarget, true);
  assert.equal(missing.truncated, false);
  assert.equal(missing.pending, null);
  assert.deepEqual(missing.payload.messages, []);
  recordDeliveredCursor(state, 'sess-empty', missing.delivered);
  assert.equal(state.cursors.get('sess-empty'), 5, 'missing continuation target keeps cursor');

  const endState = createEconomyState();
  const text = 'hello';
  const atEnd = paginateMessagePayload(
    { ok: true, sessionId: 'sess-end', messages: [{ seq: 8, role: 'assistant', text }] },
    { maxChars: 500, messageSeq: 8, offset: text.length },
  );
  assert.equal(atEnd.empty, false);
  assert.equal(atEnd.truncated, false);
  assert.equal(atEnd.pending, null);
  assert.equal(atEnd.payload.messages.length, 1);
  assert.equal(atEnd.payload.messages[0].text, '');
  assert.equal(atEnd.payload.messages[0].nextOffset, undefined);
  recordDeliveredCursor(endState, 'sess-end', atEnd.delivered);
  assert.equal(endState.cursors.get('sess-end'), 8, 'offset at end completes the message cleanly');

  // 预算连最小页面都放不下时：不抛错、不交付消息、游标不动。
  const tiny = paginateMessagePayload(
    { ok: true, sessionId: 'sess-tiny', messages: [{ seq: 1, text: 'abcdef' }] },
    { maxChars: 1 },
  );
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.empty, false);
  assert.equal(tiny.pending, null);
  assert.deepEqual(tiny.payload.messages, []);
  recordDeliveredCursor(state, 'sess-tiny', tiny.delivered);
  assert.equal(state.cursors.has('sess-tiny'), false);
});

test('批量等待回包分页：只推进已完整交付 target 的独立游标', () => {
  const a = { seq: 1, role: 'assistant', text: `a-${'x'.repeat(150)}` };
  const b = { seq: 2, role: 'assistant', text: `b-${'y'.repeat(150)}` };
  const payload = {
    ok: true,
    results: [
      { sessionId: 'sess-a', status: 'still_running', messages: [a] },
      { sessionId: 'sess-b', status: 'still_running', messages: [b] },
    ],
  };
  const firstOnly = {
    ...payload,
    results: [{ ...payload.results[0] }, { ...payload.results[1], messages: [] }],
  };
  const maxChars = JSON.stringify(firstOnly).length + 5;

  const page = paginateMessagePayload(payload, { maxChars });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.payload.results[0].messages.map((message) => message.seq), [1]);
  assert.deepEqual(page.payload.results[1].messages, []);

  const state = createEconomyState();
  recordBatchDeliveredCursors(state, page.delivered);
  assert.equal(state.cursors.get('sess-a'), 1);
  assert.equal(state.cursors.has('sess-b'), false, 'undelivered target cursor must not move');
});
