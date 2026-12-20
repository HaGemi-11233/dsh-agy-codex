/**
 * P2 [203] Codex economy guard: preview history trimming and Map LRU eviction.
 *
 * Covers:
 *   - mergePreviewHistory (via mergeWaitPayloads) clips each preview to
 *     LIVE_PREVIEW_MAX_CHARS, dedupes, and keeps only the latest
 *     PREVIEW_HISTORY_MAX_ITEMS previews;
 *   - previews already covered by merged messages[] / transcript.messages[]
 *     are omitted along with liveTextPreviews/liveTextPreview;
 *   - completed payloads whose previews are not covered still retain up to
 *     PREVIEW_HISTORY_MAX_ITEMS clipped previews (backward compatibility);
 *   - state.cursors and state.lastPreviews evict least-recently-used entries
 *     above maxEntries (createEconomyState option or env override), and
 *     refreshed/updated entries are not evicted early.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CURSOR_MAP_MAX_ENTRIES,
  LIVE_PREVIEW_MAX_CHARS,
  PREVIEW_HISTORY_MAX_ITEMS,
  createEconomyState,
  mergeWaitPayloads,
  prepareContextArgs,
  recordDeliveredCursor,
  shapeWaitResponse,
} from '../clients/codex-plugin/bin/lib/economy-guard.mjs';

test('economy-guard exposes preview history and cursor map limits', () => {
  assert.equal(PREVIEW_HISTORY_MAX_ITEMS, 3);
  assert.equal(CURSOR_MAP_MAX_ENTRIES, 512);
});

test('mergeWaitPayloads clips previews, dedupes, and keeps only the latest three', () => {
  const longPreview = `${'x'.repeat(300)}TAIL`;
  const rounds = [
    { ok: true, status: 'still_running', sessionId: 'sess-p', liveTextPreview: 'p1' },
    { ok: true, status: 'still_running', sessionId: 'sess-p', liveTextPreview: longPreview },
    { ok: true, status: 'still_running', sessionId: 'sess-p', liveTextPreview: 'p1' },
    { ok: true, status: 'still_running', sessionId: 'sess-p', liveTextPreview: 'p3' },
    { ok: true, status: 'still_running', sessionId: 'sess-p', liveTextPreview: 'p4' },
  ];
  const merged = mergeWaitPayloads(rounds);
  const clippedLong = `…${longPreview.slice(-(LIVE_PREVIEW_MAX_CHARS - 1))}`;
  assert.equal(clippedLong.length, LIVE_PREVIEW_MAX_CHARS);
  assert.deepEqual(merged.liveTextPreviews, [clippedLong, 'p3', 'p4']);
  assert.equal(merged.liveTextPreviews.length, PREVIEW_HISTORY_MAX_ITEMS);
  assert.equal(merged.liveTextPreviews[0].slice(0, 1), '…');
  assert.equal(merged.liveTextPreview, 'p4');
});

test('mergeWaitPayloads keeps clipped preview history when completed and messages do not cover it', () => {
  const longPreview = `${'y'.repeat(280)}END`;
  const merged = mergeWaitPayloads([
    { ok: true, status: 'still_running', sessionId: 'sess-done', liveTextPreview: 'early' },
    { ok: true, status: 'still_running', sessionId: 'sess-done', liveTextPreview: longPreview },
    {
      ok: true,
      status: 'completed',
      sessionId: 'sess-done',
      replyReceived: true,
      nextSeq: 2,
      messages: [
        { seq: 1, text: 'final message' },
        { seq: 2, text: 'second message' },
      ],
    },
  ]);
  const clipped = `…${longPreview.slice(-(LIVE_PREVIEW_MAX_CHARS - 1))}`;
  assert.equal(merged.status, 'completed');
  assert.deepEqual(merged.liveTextPreviews, ['early', clipped]);
  assert.equal(merged.liveTextPreview, clipped);
});

test('mergeWaitPayloads omits previews already covered by merged messages or transcript', () => {
  const single = mergeWaitPayloads([
    { ok: true, status: 'still_running', sessionId: 'sess-m', liveTextPreview: 'alpha' },
    {
      ok: true,
      status: 'completed',
      sessionId: 'sess-m',
      replyReceived: true,
      nextSeq: 2,
      messages: [
        { seq: 1, text: 'message alpha full' },
        { seq: 2, text: 'done' },
      ],
    },
  ]);
  assert.equal('liveTextPreviews' in single, false);
  assert.equal('liveTextPreview' in single, false);

  const transcript = mergeWaitPayloads([
    { ok: true, status: 'still_running', sessionId: 'sess-t', liveTextPreview: 'beta' },
    {
      ok: true,
      status: 'completed',
      sessionId: 'sess-t',
      replyReceived: true,
      nextSeq: 2,
      transcript: { messages: [{ seq: 1, text: 'beta transcript' }] },
    },
  ]);
  assert.equal('liveTextPreviews' in transcript, false);
  assert.equal('liveTextPreview' in transcript, false);

  const partial = mergeWaitPayloads([
    { ok: true, status: 'still_running', sessionId: 'sess-q', liveTextPreview: 'covered' },
    { ok: true, status: 'still_running', sessionId: 'sess-q', liveTextPreview: 'fresh' },
    {
      ok: true,
      status: 'still_running',
      sessionId: 'sess-q',
      liveTextPreview: 'hidden',
      messages: [{ seq: 1, text: 'prefix hidden suffix' }],
    },
  ]);
  assert.deepEqual(partial.liveTextPreviews, ['covered', 'fresh']);
  assert.equal(partial.liveTextPreview, 'fresh');

  const batch = mergeWaitPayloads([
    {
      ok: true,
      results: [
        {
          sessionId: 'b1',
          status: 'still_running',
          liveTextPreview: 'b1-preview',
          messages: [{ seq: 1, text: 'x' }],
        },
        { sessionId: 'b2', status: 'still_running', liveTextPreview: 'b2-preview' },
      ],
    },
    {
      ok: true,
      results: [
        {
          sessionId: 'b1',
          status: 'completed',
          replyReceived: true,
          nextSeq: 2,
          liveTextPreview: 'b1-preview',
          messages: [{ seq: 2, text: 'b1-preview final' }],
        },
        { sessionId: 'b2', status: 'still_running', liveTextPreview: 'b2-next' },
      ],
    },
  ]);
  const b1 = batch.results.find((item) => item.sessionId === 'b1');
  const b2 = batch.results.find((item) => item.sessionId === 'b2');
  assert.equal('liveTextPreviews' in b1, false);
  assert.equal('liveTextPreview' in b1, false);
  assert.deepEqual(b2.liveTextPreviews, ['b2-preview', 'b2-next']);
  assert.equal(b2.liveTextPreview, 'b2-next');
});

test('state.cursors evicts least-recently-used entries above maxEntries', () => {
  const state = createEconomyState({ maxEntries: 3 });
  const record = (sid, seq) =>
    recordDeliveredCursor(state, sid, {
      ok: true,
      status: 'still_running',
      messages: [{ seq }],
    });

  record('s1', 1);
  record('s2', 2);
  record('s3', 3);
  assert.deepEqual([...state.cursors.keys()], ['s1', 's2', 's3']);

  const prepared = prepareContextArgs({ sessionId: 's1' }, state, {});
  assert.equal(prepared.sinceSeq, 1);
  assert.deepEqual(
    [...state.cursors.keys()],
    ['s2', 's3', 's1'],
    'reading a cursor for sinceSeq refreshes its LRU position',
  );

  record('s4', 4);
  assert.equal(state.cursors.has('s2'), false, 'least recently used cursor is evicted');
  assert.deepEqual([...state.cursors.keys()], ['s3', 's1', 's4']);

  record('s3', 1);
  assert.equal(state.cursors.get('s3'), 3, 'cursor values remain monotonic');
  assert.deepEqual([...state.cursors.keys()], ['s1', 's4', 's3'], 'updating refreshes LRU position');

  record('s5', 5);
  assert.equal(state.cursors.has('s1'), false);
  assert.deepEqual([...state.cursors.keys()], ['s4', 's3', 's5']);
  assert.equal(state.cursors.size, 3);
});

test('state.lastPreviews evicts least-recently-used entries and refreshes on dedupe reads', () => {
  const state = createEconomyState({ maxEntries: 2 });
  const shape = (sid, preview) =>
    shapeWaitResponse(
      { ok: true, status: 'still_running', sessionId: sid, liveTextPreview: preview },
      state,
      { sessionId: sid },
    );

  shape('s1', 'a');
  shape('s2', 'b');
  assert.deepEqual([...state.lastPreviews.keys()], ['s1', 's2']);

  const duplicate = shape('s1', 'a');
  assert.equal('liveTextPreview' in duplicate, false, 'unchanged preview is still omitted');
  assert.deepEqual(
    [...state.lastPreviews.keys()],
    ['s2', 's1'],
    'dedupe read refreshes the LRU position',
  );

  shape('s3', 'c');
  assert.equal(state.lastPreviews.has('s2'), false, 'least recently used preview is evicted');
  assert.deepEqual([...state.lastPreviews.keys()], ['s1', 's3']);
  assert.equal(state.lastPreviews.get('s1'), 'a');
  assert.equal(state.lastPreviews.get('s3'), 'c');
  assert.equal(state.lastPreviews.size, 2);
});

test('DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES configures cursor and preview map capacity', () => {
  const previous = process.env.DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES;
  process.env.DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES = '2';
  try {
    const state = createEconomyState();
    assert.equal(state.maxEntries, 2);

    for (const sid of ['s1', 's2', 's3']) {
      recordDeliveredCursor(state, sid, {
        ok: true,
        status: 'still_running',
        messages: [{ seq: 1 }],
      });
    }
    assert.deepEqual([...state.cursors.keys()], ['s2', 's3']);

    for (const [sid, preview] of [
      ['p1', 'a'],
      ['p2', 'b'],
      ['p3', 'c'],
    ]) {
      shapeWaitResponse(
        { ok: true, status: 'still_running', sessionId: sid, liveTextPreview: preview },
        state,
        { sessionId: sid },
      );
    }
    assert.deepEqual([...state.lastPreviews.keys()], ['p2', 'p3']);
  } finally {
    if (previous === undefined) delete process.env.DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES;
    else process.env.DSH_BRIDGE_CURSOR_MAP_MAX_ENTRIES = previous;
  }
});
