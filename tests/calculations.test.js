import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, expensesBy, expensesByMonth, findRefundsForReview, resolveRefunds, formatMinor } from '../js/calculations.js';

let n = 0;
const t = (over) => ({
  transactionId: `t${++n}`, amountMinor: 171700000, currency: 'KZT', direction: 'Debit',
  type: 'Expense', categoryId: 'food', transferId: null, relatedTransactionId: null, status: 'Confirmed', ...over,
});

test('доход, расход, чистый поток и доля сбережений', () => {
  const s = summarize([
    t({ type: 'Income', direction: 'Credit', amountMinor: 1717000000 }),
    t({ amountMinor: 1030200000 }),
  ]).KZT;
  assert.equal(s.income, 1717000000);
  assert.equal(s.expense, 1030200000);
  assert.equal(s.financialResult, 686800000);
  assert.equal(s.savingsRatePct, 40);
});

test('доход равен нулю -> доля сбережений не считается', () => {
  assert.equal(summarize([t()]).KZT.savingsRatePct, null);
});

test('валюты не смешиваются', () => {
  const s = summarize([t({ amountMinor: 500 }), t({ currency: 'USD', amountMinor: 700 })]);
  assert.equal(s.KZT.expense, 500);
  assert.equal(s.USD.expense, 700);
});

test('возврат без привязки не уменьшает расходы, с привязкой — уменьшает категорию', () => {
  const purchase = t({ amountMinor: 515100000, categoryId: 'shopping' });
  const unlinked = t({ type: 'Refund', direction: 'Credit', amountMinor: 85850000 });
  const linked = t({ type: 'Refund', direction: 'Credit', amountMinor: 171700000, relatedTransactionId: purchase.transactionId });

  const s = summarize([purchase, unlinked, linked]).KZT;
  assert.equal(s.expense, 343400000);
  assert.equal(s.unlinkedRefunds, 85850000);
  assert.equal(s.linkedRefunds, 171700000);
  assert.equal(expensesBy([purchase, unlinked, linked]).KZT.shopping, 343400000);
});

test('подтверждённый и неподтверждённый Transfer не включаются в доходы и расходы', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: 'tr1', amountMinor: 8585000000 }),
    t({ type: 'Transfer', direction: 'Credit', amountMinor: 343400000 }),
    t({ type: 'Transfer', amountMinor: 171700000 }),
  ]).KZT;
  assert.equal(s.confirmedTransfers, 8585000000);
  assert.equal(s.unconfirmedTransfers, 515100000);
  assert.equal(s.income, 0);
  assert.equal(s.expense, 0);
  assert.equal(s.financialResult, 0);
  assert.equal(expensesBy([
    t({ type: 'Transfer', transferId: 'tr1', amountMinor: 8585000000 }),
    t({ type: 'Transfer', direction: 'Credit', amountMinor: 343400000 }),
    t({ type: 'Transfer', amountMinor: 171700000 }),
  ]).KZT, undefined);
});

test('снятие наличных как Transfer и инвестиции не считаются потребительским расходом', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: 'cash-transfer-1', amountMinor: 3434000000 }),
    t({ type: 'Investment', amountMinor: 2575500000 }),
  ]).KZT;
  assert.equal(s.confirmedTransfers, 3434000000);
  assert.equal(s.investment, 2575500000);
  assert.equal(s.expense, 0);
});

test('архивные операции полностью исключаются из финансовой аналитики', () => {
  const activeIncome = t({ type: 'Income', direction: 'Credit', amountMinor: 1717000000 });
  const activeExpense = t({ amountMinor: 515100000 });
  const archivedExpense = t({ amountMinor: 1545300000, status: 'Archived' });
  const archivedIncome = t({ type: 'Income', direction: 'Credit', amountMinor: 858500000, status: 'Archived' });

  const rows = [activeIncome, activeExpense, archivedExpense, archivedIncome];
  const s = summarize(rows).KZT;
  assert.equal(s.income, 1717000000);
  assert.equal(s.expense, 515100000);
  assert.equal(s.financialResult, 1201900000);
  assert.equal(s.operationCount, 2);
  assert.equal(s.savingsRatePct, 70);
  assert.deepEqual(expensesBy(rows).KZT, { food: 515100000 });
});

test('возврат по архивной покупке не уменьшает расходы активной аналитики', () => {
  const archivedPurchase = t({ amountMinor: 515100000, status: 'Archived' });
  const refund = t({ type: 'Refund', direction: 'Credit', amountMinor: 171700000, relatedTransactionId: archivedPurchase.transactionId });
  const summary = summarize([archivedPurchase, refund]).KZT;
  assert.equal(summary.expense, 0);
  assert.equal(summary.linkedRefunds, 0);
  assert.equal(summary.unlinkedRefunds, 171700000);
  assert.deepEqual(expensesBy([archivedPurchase, refund]).KZT, undefined);
});

test('formatMinor', () => {
  assert.equal(formatMinor(45276603200), '452\u00a0766\u00a0032,00');
  assert.equal(formatMinor(20363620), '203\u00a0636,20');
  assert.equal(formatMinor(5), '0,05');
  assert.equal(formatMinor(-150), '-1,50');
});

// --- Refund: привязка, месяц поступления, частичные возвраты, превышение ---

const refundOf = (purchase, amountMinor, date, over = {}) => t({
  type: 'Refund', direction: 'Credit', amountMinor, date, relatedTransactionId: purchase.transactionId, ...over,
});

test('привязанный возврат уменьшает категорию покупки в месяце поступления денег', () => {
  const purchase = t({ amountMinor: 515100000, categoryId: 'shopping', date: '2026-10-28' });
  const refund = refundOf(purchase, 171700000, '2026-11-03');
  const byMonth = expensesByMonth([purchase, refund]).KZT;
  assert.deepEqual(byMonth['2026-10'], { shopping: 515100000 });
  assert.deepEqual(byMonth['2026-11'], { shopping: -171700000 });
  // сумма по всем месяцам совпадает с общей сводкой
  assert.equal(expensesBy([purchase, refund]).KZT.shopping, 343400000);
  assert.equal(summarize([purchase, refund]).KZT.expense, 343400000);
});

test('непривязанный возврат не уменьшает расходы ни в одном разрезе', () => {
  const purchase = t({ amountMinor: 515100000, categoryId: 'shopping', date: '2026-11-01' });
  const refund = t({ type: 'Refund', direction: 'Credit', amountMinor: 85850000, date: '2026-11-02' });
  assert.deepEqual(expensesByMonth([purchase, refund]).KZT, { '2026-11': { shopping: 515100000 } });
  assert.equal(summarize([purchase, refund]).KZT.expense, 515100000);
  assert.equal(summarize([purchase, refund]).KZT.unlinkedRefunds, 85850000);
});

test('несколько частичных возвратов на одну покупку применяются все', () => {
  const purchase = t({ amountMinor: 515100000, date: '2026-11-01' });
  const r1 = refundOf(purchase, 171700000, '2026-11-05');
  const r2 = refundOf(purchase, 343400000, '2026-12-01'); // вместе ровно на сумму покупки
  const s = summarize([purchase, r1, r2]).KZT;
  assert.equal(s.expense, 0);
  assert.equal(s.linkedRefunds, 515100000);
  assert.equal(s.reviewRefunds, 0);
  assert.deepEqual(findRefundsForReview([purchase, r1, r2]), []);
});

test('спецификация 2.3: покупка 34 340 000, возвраты 8 585 000 и 30 906 000 -> учтено 34 340 000, превышение 5 151 000, чистый расход 0', () => {
  const purchase = t({ transactionId: 'p', amountMinor: 3434000000, date: '2026-11-01' });
  const r1 = refundOf(purchase, 858500000, '2026-11-05', { transactionId: 'r1' });
  const r2 = refundOf(purchase, 3090600000, '2026-11-09', { transactionId: 'r2' });
  const rows = [purchase, r1, r2];
  const s = summarize(rows).KZT;
  assert.equal(s.linkedRefunds, 3434000000);   // учтено ровно сумма покупки
  assert.equal(s.reviewRefunds, 515100000);    // превышение
  assert.equal(s.expense, 0);               // чистый расход
  assert.deepEqual(expensesBy(rows).KZT, { food: 0 });
  assert.deepEqual(expensesByMonth(rows).KZT, { '2026-11': { food: 0 } });
  const resolved = resolveRefunds(rows);
  assert.deepEqual([resolved.get('r1').appliedMinor, resolved.get('r1').excessMinor], [858500000, 0]);
  assert.deepEqual([resolved.get('r2').appliedMinor, resolved.get('r2').excessMinor], [2575500000, 515100000]);
  assert.deepEqual(findRefundsForReview(rows).map((x) => x.transactionId), ['r2']); // превышение у последнего
});

test('возврат больше покупки одним платежом: учитывается сумма покупки, остаток на проверку', () => {
  const purchase = t({ amountMinor: 171700000, date: '2026-11-01' });
  const refund = refundOf(purchase, 171701717, '2026-11-02');
  const s = summarize([purchase, refund]).KZT;
  assert.equal(s.expense, 0);
  assert.equal(s.linkedRefunds, 171700000);
  assert.equal(s.reviewRefunds, 1717);
});

test('после исчерпания покупки следующие возвраты целиком идут в превышение', () => {
  const purchase = t({ amountMinor: 171700000, date: '2026-11-01' });
  const r1 = refundOf(purchase, 171700000, '2026-11-02', { transactionId: 'r1' });
  const r2 = refundOf(purchase, 68680000, '2026-11-03', { transactionId: 'r2' });
  const r3 = refundOf(purchase, 17170000, '2026-11-04', { transactionId: 'r3' });
  const s = summarize([purchase, r1, r2, r3]).KZT;
  assert.equal(s.expense, 0);
  assert.equal(s.linkedRefunds, 171700000);
  assert.equal(s.reviewRefunds, 85850000);
});

test('порядок применения: по дате, затем по ID; порядок в массиве не важен', () => {
  const purchase = t({ amountMinor: 515100000, date: '2026-11-01' });
  const late = refundOf(purchase, 343400000, '2026-11-20', { transactionId: 'a-late' });
  const early = refundOf(purchase, 343400000, '2026-11-05', { transactionId: 'z-early' });
  const rows = [purchase, late, early]; // в массиве поздний первым
  const s = summarize(rows).KZT;
  assert.equal(s.linkedRefunds, 515100000);
  assert.equal(s.reviewRefunds, 171700000);
  assert.deepEqual(findRefundsForReview(rows).map((x) => x.transactionId), ['a-late']);

  // одинаковая дата: выигрывает меньший ID, превышение у большего
  const x1 = refundOf(purchase, 343400000, '2026-11-05', { transactionId: 'b' });
  const x2 = refundOf(purchase, 343400000, '2026-11-05', { transactionId: 'a' });
  assert.deepEqual(findRefundsForReview([purchase, x1, x2]).map((x) => x.transactionId), ['b']);
  assert.deepEqual(findRefundsForReview([purchase, x2, x1]).map((x) => x.transactionId), ['b']);
});

test('возврат в другой валюте или на не-Expense не применяется', () => {
  const purchase = t({ amountMinor: 171700000, date: '2026-11-01' });
  const income = t({ type: 'Income', direction: 'Credit', amountMinor: 171700000 });
  const usdRefund = refundOf(purchase, 100, '2026-11-02', { currency: 'USD' });
  const toIncome = refundOf(income, 100, '2026-11-02');
  const s = summarize([purchase, income, usdRefund, toIncome]);
  assert.equal(s.KZT.expense, 171700000);
  assert.equal(s.KZT.unlinkedRefunds, 100);
  assert.equal(s.USD.unlinkedRefunds, 100);
});

test('архивный возврат не участвует и не занимает остаток покупки', () => {
  const purchase = t({ amountMinor: 171700000, date: '2026-11-01' });
  const archived = refundOf(purchase, 171700000, '2026-11-02', { status: 'Archived' });
  const live = refundOf(purchase, 171700000, '2026-11-03');
  const s = summarize([purchase, archived, live]).KZT;
  assert.equal(s.expense, 0);
  assert.equal(s.reviewRefunds, 0);
});

test('переименование: поля netFlow в сводке больше нет, есть financialResult', () => {
  const s = summarize([t({ type: 'Income', direction: 'Credit', amountMinor: 500 })]).KZT;
  assert.ok('financialResult' in s);
  assert.ok(!('netFlow' in s));
});

// --- confirmedTransfers: каждый TransferID один раз ---

test('пара с одним TransferID считается в confirmedTransfers один раз', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: 'tr1', amountMinor: 8585000000 }),
    t({ type: 'Transfer', direction: 'Credit', transferId: 'tr1', amountMinor: 8585000000 }),
  ]).KZT;
  assert.equal(s.confirmedTransfers, 8585000000);
  assert.equal(s.operationCount, 2); // обе операции остаются в числе операций
  assert.equal(s.income, 0);
  assert.equal(s.expense, 0);
});

test('разные TransferID суммируются, валюты не смешиваются', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: 'tr1', amountMinor: 100 }),
    t({ type: 'Transfer', transferId: 'tr2', amountMinor: 200 }),
    t({ type: 'Transfer', transferId: 'tr1', currency: 'USD', amountMinor: 7 }),
  ]);
  assert.equal(s.KZT.confirmedTransfers, 300);
  assert.equal(s.USD.confirmedTransfers, 7);
});

test('вариант А: пустой TransferID (null, undefined, пустая строка) = неподтверждённый перевод', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: null, amountMinor: 100 }),
    t({ type: 'Transfer', transferId: undefined, amountMinor: 200 }),
    t({ type: 'Transfer', transferId: '', amountMinor: 400 }),
  ]).KZT;
  assert.equal(s.unconfirmedTransfers, 700);
  assert.equal(s.confirmedTransfers, 0);
  assert.equal(s.expense, 0);
  assert.equal(s.income, 0);
});

test('архивная нога пары не учитывается; оставшаяся с TransferID считается один раз', () => {
  const s = summarize([
    t({ type: 'Transfer', transferId: 'tr1', amountMinor: 100 }),
    t({ type: 'Transfer', direction: 'Credit', transferId: 'tr1', amountMinor: 100, status: 'Archived' }),
  ]).KZT;
  assert.equal(s.confirmedTransfers, 100);
});

// --- Critical 2: в аналитику попадают только Confirmed ---

const NOT_CONFIRMED = ['Pending', 'Review', 'Archived', undefined, null, '', 'confirmed'];

test('Pending, Review, Archived и записи без статуса не попадают ни в одну сводку', () => {
  for (const status of NOT_CONFIRMED) {
    const rows = [
      t({ type: 'Income', direction: 'Credit', amountMinor: 1545300000, status }),
      t({ amountMinor: 686800000, status }),
      t({ type: 'Investment', amountMinor: 515100000, status }),
      t({ type: 'Transfer', transferId: 'tr1', amountMinor: 343400000, status }),
      t({ type: 'Transfer', amountMinor: 171700000, status }),
    ];
    assert.deepEqual(summarize(rows), {}, `status=${String(status)}`);
    assert.deepEqual(expensesBy(rows), {}, `status=${String(status)}`);
    assert.deepEqual(expensesByMonth(rows), {}, `status=${String(status)}`);
  }
});

test('смесь статусов: считаются только Confirmed', () => {
  const rows = [
    t({ type: 'Income', direction: 'Credit', amountMinor: 1717000000 }),
    t({ amountMinor: 515100000 }),
    t({ amountMinor: 1201900000, status: 'Pending' }),
    t({ amountMinor: 1373600000, status: 'Review' }),
    t({ type: 'Income', direction: 'Credit', amountMinor: 858500000, status: 'Pending' }),
  ];
  const s = summarize(rows).KZT;
  assert.equal(s.income, 1717000000);
  assert.equal(s.expense, 515100000);
  assert.equal(s.financialResult, 1201900000);
  assert.equal(s.operationCount, 2);
  assert.deepEqual(expensesBy(rows).KZT, { food: 515100000 });
});

test('возврат в Review и покупка в Pending не влияют на расходы подтверждённой покупки', () => {
  const purchase = t({ amountMinor: 515100000, date: '2026-11-01' });
  const reviewRefund = refundOf(purchase, 171700000, '2026-11-02', { status: 'Review' });
  const pendingPurchase = t({ amountMinor: 85850000, status: 'Pending' });
  const refundOfPending = refundOf(pendingPurchase, 85850000, '2026-11-03');
  const s = summarize([purchase, reviewRefund, pendingPurchase, refundOfPending]).KZT;
  assert.equal(s.expense, 515100000);
  assert.equal(s.linkedRefunds, 0);
  assert.equal(s.unlinkedRefunds, 85850000); // подтверждённый возврат на неподтверждённую покупку не привязан
});
