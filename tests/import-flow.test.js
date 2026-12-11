import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareImport, confirmDrafts, ImportBlockedError } from '../js/import-queue.js';

const NOW = new Date('2026-11-30T10:00:00Z');
const parsed = () => [
  { bank: 'Kaspi', accountId: 'a1', date: '10.11.26', amount: '345,67', currency: 'KZT', direction: 'Debit', type: 'Expense', description: 'Покупка' },
  { bank: 'Kaspi', accountId: 'a1', date: '12.11.26', amount: '234,56', currency: 'KZT', direction: 'Credit', type: 'Income', description: 'Пополнение' },
];
const expected = {
  transactionCount: 2, totalDebit: '345,67', totalCredit: '234,56',
  openingBalance: '432,10', closingBalance: '320,99',
};

test('полный сценарий: подготовка -> подтверждение -> 2 операции Confirmed', async () => {
  const prepared = await prepareImport(parsed(), { expected, now: NOW });
  assert.equal(prepared.report.canAutoComplete, true);
  assert.equal(prepared.importStatus, 'Draft');

  const result = confirmDrafts(prepared, { now: NOW });
  assert.equal(result.transactions.length, 2);
  assert.ok(result.transactions.every((t) => t.status === 'Confirmed'));
  assert.equal(result.log.importStatus, 'Completed');
  assert.equal(result.log.importedCount, 2);
});

test('повторное подтверждение того же импорта не создаёт дублей (идемпотентность)', async () => {
  const prepared = await prepareImport(parsed(), { expected, now: NOW });
  const first = confirmDrafts(prepared, { now: NOW });
  const second = confirmDrafts(prepared, { existing: first.transactions, now: NOW });
  assert.equal(second.transactions.length, 0);
  assert.ok(second.skipped.every((s) => s.reason === 'AlreadyConfirmed'));
});

test('повторный импорт того же PDF: операции помечены как дубликаты и не записываются', async () => {
  const first = confirmDrafts(await prepareImport(parsed(), { expected, now: NOW }), { now: NOW });

  const again = await prepareImport(parsed(), { expected, existing: first.transactions, now: NOW });
  assert.equal(again.duplicates.length, 2);

  const result = confirmDrafts(again, { existing: first.transactions, now: NOW });
  assert.equal(result.transactions.length, 0);
  assert.equal(result.log.duplicateCount, 2);
});

test('пользователь решил NotDuplicate -> операция записывается', async () => {
  const first = confirmDrafts(await prepareImport(parsed(), { expected, now: NOW }), { now: NOW });
  const again = await prepareImport(parsed(), { expected, existing: first.transactions, now: NOW });
  again.duplicates.forEach((d) => { d.decision = 'NotDuplicate'; });

  const result = confirmDrafts(again, { existing: first.transactions, now: NOW });
  assert.equal(result.transactions.length, 2);
});

test('импорт не сходится с выпиской -> блокируется без явного разрешения', async () => {
  const prepared = await prepareImport(parsed().slice(0, 1), { expected, now: NOW });
  assert.equal(prepared.report.canAutoComplete, false);
  assert.throws(() => confirmDrafts(prepared, { now: NOW }), ImportBlockedError);
});

test('частичный импорт возможен только с allowPartial и помечается CompletedWithWarnings', async () => {
  const prepared = await prepareImport(parsed().slice(0, 1), { expected, now: NOW });
  const result = confirmDrafts(prepared, { allowPartial: true, now: NOW });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.log.importStatus, 'CompletedWithWarnings');
});

test('нераспознанная строка попадает в rejected и блокирует автозавершение', async () => {
  const bad = [...parsed(), { bank: 'Kaspi', accountId: 'a1', date: 'мусор', amount: 1, currency: 'KZT', direction: 'Debit', type: 'Expense', description: 'x' }];
  const prepared = await prepareImport(bad, { expected, now: NOW });
  assert.equal(prepared.rejected.length, 1);
  assert.equal(prepared.drafts.length, 2);
  assert.equal(prepared.report.canAutoComplete, false);
});

test('выбраны не все черновики -> остальные пропускаются', async () => {
  const prepared = await prepareImport(parsed(), { expected, now: NOW });
  const result = confirmDrafts(prepared, { selectedDraftIds: [prepared.drafts[0].draftId], allowPartial: true, now: NOW });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.skipped[0].reason, 'NotSelected');
});

test('возврат попадает в Review и не теряется при подтверждении', async () => {
  const refund = [{ bank: 'Kaspi', accountId: 'a1', date: '10.11.26', amount: 4321, currency: 'KZT', direction: 'Credit', type: 'Refund', description: 'Возврат' }];
  const prepared = await prepareImport(refund, { now: NOW });
  assert.equal(prepared.drafts[0].status, 'Review');
  assert.equal(confirmDrafts(prepared, { now: NOW }).transactions.length, 1);
});

// Решение пользователя 02.12.2026: импорт подтверждает пачку целиком, Review входит в неё.
const REFUND_ROW = { bank: 'Kaspi', accountId: 'a1', date: '10.11.26', amount: 4321, currency: 'KZT', direction: 'Credit', type: 'Refund', description: 'Возврат' };
const PURCHASE_ROW = { bank: 'Kaspi', accountId: 'a1', date: '10.11.26', amount: 1500, currency: 'KZT', direction: 'Debit', type: 'Expense', description: 'Покупка MAGNUM' };

test('Review подтверждается вместе с Pending одной партией, без отдельного решения', async () => {
  const prepared = await prepareImport([PURCHASE_ROW, REFUND_ROW], { now: NOW });
  assert.deepEqual(prepared.drafts.map((d) => d.status), ['Pending', 'Review']);
  const r = confirmDrafts(prepared, { now: NOW });
  assert.deepEqual(r.transactions.map((t) => t.transactionId), prepared.drafts.map((d) => d.draftId));
  assert.ok(r.transactions.every((t) => t.status === 'Confirmed'));
  assert.deepEqual(r.skipped, []);
  assert.equal(r.log.importStatus, 'Completed');
});

test('подтверждённый возврат остаётся непривязанным, а неподтверждённый перевод — с пустым TransferID', async () => {
  const transfer = { ...PURCHASE_ROW, type: 'Transfer', description: 'Перевод' };
  const prepared = await prepareImport([REFUND_ROW, transfer], { now: NOW });
  const r = confirmDrafts(prepared, { now: NOW });
  const byType = Object.fromEntries(r.transactions.map((t) => [t.type, t]));
  assert.equal(byType.Refund.relatedTransactionId, null);
  assert.equal(byType.Transfer.transferId, null); // вариант А: разбирается после импорта
  assert.equal(byType.Transfer.status, 'Confirmed');
});

test('Review, выбранный явно, подтверждается; невыбранный получает NotSelected', async () => {
  const prepared = await prepareImport([PURCHASE_ROW, REFUND_ROW], { now: NOW });
  const [purchase, refund] = prepared.drafts;
  const r = confirmDrafts(prepared, { now: NOW, selectedDraftIds: [refund.draftId], allowPartial: true });
  assert.deepEqual(r.transactions.map((t) => t.transactionId), [refund.draftId]);
  assert.deepEqual(r.skipped, [{ draftId: purchase.draftId, reason: 'NotSelected' }]);
});

test('ValidationErrors блокируют подтверждение даже для Review', async () => {
  const bad = { ...REFUND_ROW, direction: 'Debit' }; // Refund со списанием: ошибка проверки
  const prepared = await prepareImport([bad], { now: NOW });
  assert.equal(prepared.drafts[0].status, 'Review');
  assert.ok(prepared.drafts[0].validationErrors.length > 0);
  const r = confirmDrafts(prepared, { now: NOW, allowPartial: true });
  assert.equal(r.transactions.length, 0);
  assert.deepEqual(r.skipped, [{ draftId: prepared.drafts[0].draftId, reason: 'ValidationErrors' }]);
});

test('в confirmDrafts нет отдельного решения по Review: лишние параметры ничего не меняют', async () => {
  const prepared = await prepareImport([REFUND_ROW], { now: NOW });
  const r = confirmDrafts(prepared, { now: NOW, reviewedDraftIds: [] });
  assert.equal(r.transactions.length, 1);
  assert.ok(!r.skipped.some((s) => /Review/.test(s.reason)));
});
