import test from 'node:test';
import assert from 'node:assert/strict';
import { alphaTarget } from './alpha.mjs';
import { betaTarget } from './beta.mjs';
import { gammaTarget } from './gamma.mjs';

test('alphaTarget normalizes paths, removes dot segments, and redacts secrets', () => {
  assert.equal(
    alphaTarget('  \\users\\alice\\..\\bob//profile?token=s3cret&tab=1  '),
    '/alpha/users/bob/profile?token=***&tab=1',
  );
  assert.equal(alphaTarget(''), '/alpha');
});

test('betaTarget keeps query data while redacting secret and token values', () => {
  assert.equal(
    betaTarget('../scratch//secret.txt?secret=abc&mode=ro'),
    '/beta/scratch/secret.txt?secret=***&mode=ro',
  );
  assert.equal(betaTarget('   '), '/beta');
});

test('gammaTarget redacts multiple secret parameters and keeps ordinary query fields', () => {
  assert.equal(
    gammaTarget('docs/./guide?token=abc&secret=xyz&lang=zh'),
    '/gamma/docs/guide?token=***&secret=***&lang=zh',
  );
  assert.equal(gammaTarget(''), '/gamma');
});
