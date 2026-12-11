import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPreviewFromParsed } from '../ui/import-page.js';
import { normalizeTransaction, computeFingerprint } from '../js/normalizer.js';

const row = (over = {}) => ({
  bank: 'Kaspi', accountId: 'KZ-1', date: '2026-11-10', time: null, amount: '1500', currency: 'KZT',
  direction: 'Debit', type: 'Expense', description: 'Покупка MAGNUM', sourceTransactionId: null, ...over,
});
const out = (parsed) => ({
  parsed, info: {}, unmapped: [], warnings: [],
  expected: { unrecognizedRowCount: 0, totalDebit: 0, totalCredit: 0, openingBalance: 0, closingBalance: 0 },
});
let n = 0;
const idFactory = () => `id-${++n}`;

test('без совпадений: дубликатов нет, черновики не теряются', async () => {
  const p = await buildPreviewFromParsed(out([row(), row({ amount: '7654', description: 'Покупка Small' })]), { idFactory });
  assert.equal(p.drafts.length, 2);
  assert.deepEqual(p.duplicates, []);
});

test('одинаковая операция дважды в одном файле: настоящий duplicate-check помечает вторую, ничего не удаляя', async () => {
  const p = await buildPreviewFromParsed(out([row(), row()]), { idFactory });
  assert.equal(p.drafts.length, 2); // обе остаются в предпросмотре
  assert.equal(p.duplicates.length, 1);
  const d = p.duplicates[0];
  assert.equal(d.draftId, p.drafts[1].draftId);
  assert.equal(d.matchMethod, 'Fingerprint');
  assert.equal(d.matchDetails.withinImport, true);
  assert.equal(d.decision, 'Pending');
  assert.equal(d.importId, p.importId);
});

test('совпадение с подтверждённой операцией из реестра попадает в ImportDuplicates', async () => {
  const tx = normalizeTransaction(row());
  const existing = [{ ...tx, transactionId: 'tx-old', importId: 'imp-old', fingerprint: await computeFingerprint(tx) }];
  const p = await buildPreviewFromParsed(out([row()]), { existing, idFactory });
  assert.equal(p.duplicates.length, 1);
  assert.equal(p.duplicates[0].existingTransactionId, 'tx-old');
  assert.equal(p.duplicates[0].existingImportId, 'imp-old');
  assert.equal(p.duplicates[0].decision, 'Pending');
});

test('одинаковые дата и сумма при разном описании не считаются безусловным дубликатом, а уходят на проверку', async () => {
  const tx = normalizeTransaction(row());
  const existing = [{ ...tx, transactionId: 'tx-old', importId: 'imp-old', fingerprint: await computeFingerprint(tx) }];
  const p = await buildPreviewFromParsed(out([row({ description: 'Совсем другой магазин' })]), { existing, idFactory });
  assert.equal(p.duplicates.length, 1);
  assert.equal(p.duplicates[0].matchMethod, 'Composite');
  assert.ok(p.duplicates[0].matchScore < 1);
  assert.equal(p.duplicates[0].decision, 'Pending');
});

test('Type не входит в Fingerprint: смена типа не создаёт новую операцию', async () => {
  const a = await computeFingerprint(normalizeTransaction(row({ type: 'Expense' })));
  const b = await computeFingerprint(normalizeTransaction(row({ type: 'Transfer' })));
  assert.equal(a, b);
});
