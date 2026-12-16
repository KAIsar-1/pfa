import test from 'node:test';
import assert from 'node:assert/strict';
import { chainExpected, needsChain } from '../js/statement-chain.js';
import { validateImport } from '../js/validator.js';

const base = { openingBalance: null, closingBalance: '1500.00', totalDebit: null, totalCredit: null, periodStart: '2026-11-01', periodEnd: '2026-11-30', unrecognizedRowCount: 0, summaryMismatches: [], summaryMissing: true, reconciliationComplete: false };
const log = (o) => ({ Bank: 'Forte', AccountID: 'KZ00FAKE1', ImportStatus: 'Completed', PeriodStart: '2026-10-01', PeriodEnd: '2026-10-31', StatementBalance: 100000, ...o });
const ctx = (imports) => ({ bank: 'Forte', accountId: 'KZ00FAKE1', imports });
const tx = (direction, amountMinor) => ({ direction, amountMinor, currency: 'KZT', date: '2026-11-10' });
const codes = (expected, txs = []) => validateImport(txs, expected).checks.map((c) => `${c.code}:${c.severity}`);

test('цепочка нужна только без остатка на начало и итогов, при остатке на конец', () => {
  assert.equal(needsChain(base), true);
  assert.equal(needsChain({ ...base, summaryMissing: false }), false, 'Freedom сверяется по итогам шапки');
  assert.equal(needsChain({ ...base, closingBalance: null }), false);
  assert.equal(chainExpected({ ...base, summaryMissing: false }, ctx([])).chain, undefined);
});

test('прошлая выписка кончилась днём раньше: остаток на начало из неё, сверка остатка работает', () => {
  const expected = chainExpected(base, ctx([log()]));
  assert.equal(expected.openingBalance, '1000.00');
  assert.equal(expected.chain.status, 'linked');
  assert.deepEqual(codes(expected, [tx('Credit', 70000), tx('Debit', 20000)]), [], '1000 + 700 − 200 = 1500');
  assert.deepEqual(codes(expected, [tx('Credit', 70000)]), ['BALANCE_MISMATCH:error'], 'потерянная строка видна');
});

test('первая выписка счёта: запись с предупреждением; отменённые и чужие импорты не в счёт', () => {
  const imports = [log({ ImportStatus: 'Cancelled' }), log({ AccountID: 'KZ00FAKE2' }), log({ Bank: 'Kaspi' })];
  const expected = chainExpected(base, ctx(imports));
  assert.equal(expected.chain.status, 'first');
  const report = validateImport([tx('Credit', 1)], expected);
  assert.deepEqual(report.checks.map((c) => c.code), ['FIRST_STATEMENT']);
  assert.equal(report.canAutoComplete, true);
});

test('дыра между выписками и пересечение периодов блокируют запись и называют даты', () => {
  const gap = validateImport([], chainExpected(base, ctx([log({ PeriodEnd: '2026-10-25' })])));
  assert.equal(gap.canAutoComplete, false);
  assert.match(gap.checks.find((c) => c.code === 'CHAIN_GAP').message, /26\.10\.2026–31\.10\.2026/);
  const overlap = chainExpected(base, ctx([log({ PeriodStart: '2026-10-15', PeriodEnd: '2026-11-05' })]));
  assert.equal(overlap.chain.status, 'overlap');
  assert.equal(validateImport([], overlap).canAutoComplete, false);
});

test('та же выписка ещё раз (тот же период) не считается пересечением; таблица не прочитана — запись закрыта', () => {
  assert.equal(chainExpected(base, ctx([log(), log({ PeriodStart: '2026-11-01', PeriodEnd: '2026-11-30', StatementBalance: 150000 })])).chain.status, 'linked');
  const unknown = chainExpected(base, ctx(null));
  assert.equal(validateImport([], unknown).canAutoComplete, false);
  assert.ok(validateImport([], unknown).checks.some((c) => c.code === 'CHAIN_UNKNOWN'));
});
