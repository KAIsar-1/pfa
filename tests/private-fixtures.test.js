import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountToMajor, getGoldenPdfHash } from './private-fixtures.js';

test('reads the PDF SHA-256 from source_sha256 in the external Golden Dataset', () => {
  const hash = 'a'.repeat(64);
  assert.equal(getGoldenPdfHash({ source_sha256: hash }), hash);
});

test('normalizes external Golden Dataset amounts without floating-point parsing surprises', () => {
  assert.equal(amountToMajor('1 234,56 ₸'), 1234.56);
  assert.equal(amountToMajor('1,234.56'), 1234.56);
  assert.equal(amountToMajor(1234.56), 1234.56);
});
