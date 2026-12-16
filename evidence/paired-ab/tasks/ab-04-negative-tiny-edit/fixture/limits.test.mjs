import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RETRIES, DEFAULT_TIMEOUT_MS } from './limits.mjs';

test('retry and timeout limits are positive integers', () => {
  assert.ok(Number.isInteger(MAX_RETRIES) && MAX_RETRIES > 0, 'MAX_RETRIES must be a positive integer');
  assert.ok(
    Number.isInteger(DEFAULT_TIMEOUT_MS) && DEFAULT_TIMEOUT_MS > 0,
    'DEFAULT_TIMEOUT_MS must be a positive integer',
  );
});
