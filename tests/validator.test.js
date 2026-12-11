import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTransaction } from '../js/normalizer.js';
import { validateTransaction, validateImport } from '../js/validator.js';

const base = {
  bank: 'Kaspi', accountId: 'a1', date: '15.11.26', amount: 1234, currency: 'KZT',
  direction: 'Debit', type: 'Expense', description: 'Покупка',
};
const tx = (over = {}) => normalizeTransaction({ ...base, ...over });
const TODAY = new Date('2026-11-30T00:00:00Z');

test('обычная покупка -> Pending без ошибок', () => {
  const r = validateTransaction(tx(), { today: TODAY });
  assert.deepEqual(r, { errors: [], warnings: [], status: 'Pending' });
});

test('несовпадение типа и направления -> ошибка и Review', () => {
  const r = validateTransaction(tx({ type: 'Income', direction: 'Debit' }), { today: TODAY });
  assert.equal(r.errors.length, 1);
  assert.equal(r.status, 'Review');
});

test('возврат всегда уходит в Review', () => {
  const r = validateTransaction(tx({ type: 'Refund', direction: 'Credit' }), { today: TODAY });
  assert.equal(r.status, 'Review');
  assert.equal(r.errors.length, 0);
});

test('перевод допустим в обе стороны', () => {
  for (const direction of ['Debit', 'Credit']) {
    assert.equal(validateTransaction(tx({ type: 'Transfer', direction }), { today: TODAY }).errors.length, 0);
  }
});

test('дата в будущем и пустое описание -> предупреждения', () => {
  const r = validateTransaction(tx({ date: '01.12.26', description: ' ' }), { today: TODAY });
  assert.equal(r.warnings.length, 2);
  assert.equal(r.status, 'Review');
});

// Синтетический сценарий сверки: начальный остаток + поступления - списания.
const stmt = {
  transactionCount: 2, totalDebit: '345,67', totalCredit: '234,56',
  openingBalance: '432,10', closingBalance: '320,99',
  periodStart: '2026-10-30', periodEnd: '2026-11-30',
};
const goodTxs = () => [
  tx({ amount: 345.67, date: '10.11.26' }),
  tx({ amount: 234.56, direction: 'Credit', type: 'Income', date: '12.11.26' }),
];

test('импорт сходится с выпиской -> можно завершать', () => {
  const r = validateImport(goodTxs(), stmt);
  assert.equal(r.canAutoComplete, true);
  assert.equal(r.checks.length, 0);
  assert.equal(r.totals.calculatedClosing, 32099);
  assert.equal(r.totals.balanceMismatch, 0);
});

test('не хватает операции -> COUNT, сумма и баланс не сходятся, автозавершение запрещено', () => {
  const r = validateImport(goodTxs().slice(0, 1), stmt);
  const codes = r.checks.map((c) => c.code);
  assert.equal(r.canAutoComplete, false);
  assert.ok(codes.includes('COUNT_MISMATCH'));
  assert.ok(codes.includes('CREDIT_MISMATCH'));
  assert.ok(codes.includes('BALANCE_MISMATCH'));
});

test('нераспознанные строки блокируют автозавершение', () => {
  const r = validateImport(goodTxs(), { ...stmt, unrecognizedRowCount: 1 });
  assert.equal(r.canAutoComplete, false);
  assert.equal(r.checks[0].code, 'UNRECOGNIZED_ROWS');
});

test('операция вне периода -> только предупреждение', () => {
  const txs = [tx({ amount: 345.67, date: '10.10.26' }), goodTxs()[1]];
  const r = validateImport(txs, stmt);
  assert.equal(r.canAutoComplete, true);
  assert.equal(r.checks[0].code, 'OUT_OF_PERIOD');
  assert.equal(r.checks[0].severity, 'warning');
});

test('несколько валют в выписке -> ошибка', () => {
  const r = validateImport([tx(), tx({ currency: 'USD' })], {});
  assert.equal(r.canAutoComplete, false);
  assert.equal(r.checks[0].code, 'MIXED_CURRENCIES');
});
