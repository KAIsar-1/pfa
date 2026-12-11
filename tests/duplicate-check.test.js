import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTransaction, computeFingerprint } from '../js/normalizer.js';
import { findDuplicates, descriptionSimilarity } from '../js/duplicate-check.js';

const base = {
  bank: 'Kaspi', accountId: 'a1', date: '15.11.26', amount: 12500, currency: 'KZT',
  direction: 'Debit', type: 'Expense', description: 'Покупка MAGNUM', sourceTransactionId: null,
};

let n = 0;
async function make(over = {}, extra = {}) {
  const tx = normalizeTransaction({ ...base, ...over });
  return { ...tx, fingerprint: await computeFingerprint(tx), draftId: `d${++n}`, transactionId: `t${n}`, importId: 'imp1', ...extra };
}

test('повторный импорт: полное совпадение fingerprint', async () => {
  const existing = [await make()];
  const drafts = [await make({}, { importId: 'imp2' })];
  const [r] = findDuplicates(drafts, existing);
  assert.equal(r.matchMethod, 'Fingerprint');
  assert.equal(r.matchScore, 1);
  assert.equal(r.decision, 'Pending');
  assert.equal(r.existingTransactionId, existing[0].transactionId);
});

test('одинаковые дата и сумма, но другое описание -> Composite с оценкой ниже 1', async () => {
  const existing = [await make()];
  const drafts = [await make({ description: 'Покупка Small' })];
  const [r] = findDuplicates(drafts, existing);
  assert.equal(r.matchMethod, 'Composite');
  assert.ok(r.matchScore > 0.5 && r.matchScore < 1);
});

test('SourceTransactionID сам по себе дубликат не определяет', async () => {
  const existing = [await make({ sourceTransactionId: 'X1' })];
  const drafts = [await make({ sourceTransactionId: 'X1', amount: 999, date: '16.11.26' })];
  assert.equal(findDuplicates(drafts, existing).length, 0);
});

test('разные SourceTransactionID -> разные операции, даже при совпадении даты и суммы', async () => {
  const existing = [await make({ sourceTransactionId: 'X1', description: 'a' })];
  const drafts = [await make({ sourceTransactionId: 'X2', description: 'b' })];
  assert.equal(findDuplicates(drafts, existing).length, 0);
});

test('одинаковый SourceID + совпавшие признаки -> метод SourceID', async () => {
  const existing = [await make({ sourceTransactionId: 'X1' })];
  const drafts = [await make({ sourceTransactionId: 'X1', description: 'Другое описание' })];
  const [r] = findDuplicates(drafts, existing);
  assert.equal(r.matchMethod, 'SourceID');
});

test('две одинаковые операции в одном импорте: помечается только вторая', async () => {
  const drafts = [await make(), await make()];
  const records = findDuplicates(drafts, []);
  assert.equal(records.length, 1);
  assert.equal(records[0].draftId, drafts[1].draftId);
  assert.equal(records[0].matchDetails.withinImport, true);
  assert.equal(records[0].existingTransactionId, null);
});

test('разные суммы или даты -> совпадений нет', async () => {
  const existing = [await make()];
  const drafts = [await make({ amount: 12501 }), await make({ date: '16.11.26' })];
  assert.equal(findDuplicates(drafts, existing).length, 0);
});

test('descriptionSimilarity', () => {
  assert.equal(descriptionSimilarity('a b', 'a b'), 1);
  assert.equal(descriptionSimilarity('a b', 'c d'), 0);
  assert.equal(descriptionSimilarity('', ''), 1);
});
