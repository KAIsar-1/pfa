import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_DATA_INFO, DEMO_TRANSACTIONS } from '../ui/demo-data.js';

test('demo data is generated from a synthetic public fixture', () => {
  assert.equal(DEMO_DATA_INFO.isSynthetic, true);
  assert.equal(DEMO_DATA_INFO.source, 'fixtures/public/demo.positioned-pages.json');
  assert.equal(DEMO_DATA_INFO.transactionCount, 12);
  assert.equal(DEMO_TRANSACTIONS.length, 12);
});

test('demo transactions follow the public transaction shape and contain no source identities', () => {
  for (const [index, tx] of DEMO_TRANSACTIONS.entries()) {
    assert.equal(tx.transactionId, `demo-${String(index + 1).padStart(3, '0')}`);
    assert.equal(tx.bank, 'Kaspi');
    assert.equal(tx.accountId, 'demo-kaspi-gold');
    assert.match(tx.description, /^Демо-операция \d{2}$/);
    assert.equal(tx.currency, 'KZT');
    assert.ok(Number.isSafeInteger(tx.amountMinor) && tx.amountMinor > 0);
    assert.ok(['Debit', 'Credit'].includes(tx.direction));
    assert.ok(['Expense', 'Income', 'Transfer'].includes(tx.type));
    assert.equal(tx.sourceTransactionId, null);
    assert.equal(tx.status, 'Confirmed');
    assert.equal(tx.categoryId, null);
    assert.equal(tx.subcategoryId, null);
  }
});
