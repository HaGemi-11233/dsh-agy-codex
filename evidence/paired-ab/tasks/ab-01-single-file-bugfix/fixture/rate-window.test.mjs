import test from 'node:test';
import assert from 'node:assert/strict';
import { bucketTimestamps } from './rate-window.mjs';

test('groups unordered timestamps into windows anchored at the first event', () => {
  const result = bucketTimestamps([120, 0, 180, 50], 100);
  assert.deepEqual(result, [
    { start: 0, end: 100, timestamps: [0, 50] },
    { start: 120, end: 220, timestamps: [120, 180] },
  ]);
});

test('starts a new window at the event that overflows the previous window', () => {
  const input = [140, 0, 25, 260, 210];
  const before = [...input];
  const result = bucketTimestamps(input, 100);

  assert.deepEqual(result, [
    { start: 0, end: 100, timestamps: [0, 25] },
    { start: 140, end: 240, timestamps: [140, 210] },
    { start: 260, end: 360, timestamps: [260] },
  ]);
  assert.deepEqual(input, before);
});
