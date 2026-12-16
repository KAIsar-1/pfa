import { DIRECTION, TYPE } from './types.js';
import { parseMinor } from './normalizer.js';

// Какое направление допустимо для типа операции. Transfer может быть и Debit, и Credit.
const EXPECTED_DIRECTION = {
  [TYPE.EXPENSE]: DIRECTION.DEBIT,
  [TYPE.INCOME]: DIRECTION.CREDIT,
  [TYPE.REFUND]: DIRECTION.CREDIT,
  [TYPE.CASH_WITHDRAWAL]: DIRECTION.DEBIT,
  [TYPE.INVESTMENT]: DIRECTION.DEBIT,
};

/**
 * Проверка одной нормализованной операции.
 * status: 'Review' — нужна ручная проверка, 'Pending' — можно подтверждать (ТЗ, п. 6.2).
 * @param {import('./types.js').NormalizedTransaction} tx
 */
export function validateTransaction(tx, { today = new Date() } = {}) {
  const errors = [];
  const warnings = [];

  if (!Number.isInteger(tx.amountMinor) || tx.amountMinor <= 0) {
    errors.push('Сумма должна быть положительным целым числом тиынов');
  }

  const expected = EXPECTED_DIRECTION[tx.type];
  if (expected && tx.direction !== expected) {
    errors.push(`Тип ${tx.type} не совпадает с направлением ${tx.direction}`);
  }

  if (tx.date > today.toISOString().slice(0, 10)) {
    warnings.push('Дата операции в будущем');
  }
  if (!tx.normalizedDescription) {
    warnings.push('Пустое описание операции');
  }
  if (tx.type === TYPE.REFUND) {
    warnings.push('Возврат: требуется ручная проверка и привязка к покупке');
  }

  if (tx.type === TYPE.TRANSFER) {
    warnings.push('Перевод: не учитывается в доходах и расходах, пока не подтверждён (найти связанный расход)');
  }

  const status = errors.length || warnings.length ? 'Review' : 'Pending';
  return { errors, warnings, status };
}

/**
 * Сверка импорта с данными выписки (ТЗ, п. 9.3).
 * Суммы в expected можно передавать строками или числами.
 * @param {import('./types.js').NormalizedTransaction[]} transactions
 * @param {{transactionCount?:number, totalDebit?:string|number, totalCredit?:string|number,
 *          openingBalance?:string|number, closingBalance?:string|number,
 *          periodStart?:string, periodEnd?:string, unrecognizedRowCount?:number,
 *          summaryMismatches?:object[], summaryMissing?:boolean, reconciliationComplete?:boolean}} expected
 */
export function validateImport(transactions, expected = {}) {
  const checks = [];
  const fail = (code, severity, message, exp, act) =>
    checks.push({ code, severity, message, expected: exp ?? null, actual: act ?? null });

  let debit = 0;
  let credit = 0;
  const currencies = new Set();
  for (const tx of transactions) {
    currencies.add(tx.currency);
    if (tx.direction === DIRECTION.DEBIT) debit += tx.amountMinor;
    else credit += tx.amountMinor;
  }

  if (currencies.size > 1) {
    fail('MIXED_CURRENCIES', 'error', 'В одной выписке несколько валют: суммы нельзя сверять напрямую');
  }

  if (expected.transactionCount != null && expected.transactionCount !== transactions.length) {
    fail('COUNT_MISMATCH', 'error', 'Количество операций не совпадает с ожидаемым',
      expected.transactionCount, transactions.length);
  }

  if (expected.unrecognizedRowCount > 0) {
    fail('UNRECOGNIZED_ROWS', 'error', 'Есть нераспознанные строки', 0, expected.unrecognizedRowCount);
  }

  if (expected.totalDebit != null) {
    const exp = parseMinor(expected.totalDebit, { allowZero: true });
    if (exp !== debit) fail('DEBIT_MISMATCH', 'error', 'Сумма списаний не совпадает с выпиской', exp, debit);
  }
  if (expected.totalCredit != null) {
    const exp = parseMinor(expected.totalCredit, { allowZero: true });
    if (exp !== credit) fail('CREDIT_MISMATCH', 'error', 'Сумма поступлений не совпадает с выпиской', exp, credit);
  }

  let calculatedClosing = null;
  let balanceMismatch = null;
  if (expected.openingBalance != null && expected.closingBalance != null) {
    const opening = parseMinor(expected.openingBalance, { allowZero: true });
    const closing = parseMinor(expected.closingBalance, { allowZero: true });
    calculatedClosing = opening + credit - debit;
    balanceMismatch = calculatedClosing - closing;
    if (balanceMismatch !== 0) {
      fail('BALANCE_MISMATCH', 'error', 'Расчётный остаток не совпадает с остатком в выписке',
        closing, calculatedClosing);
    }
  }

  // Выписки без начального остатка (Freedom) сверяются по итогам шапки для каждого типа операций.
  if (expected.summaryMissing === true) {
    fail('SOURCE_SUMMARY_MISSING', 'error', 'В шапке выписки не найдены итоги по типам операций: сверить нечем');
  }
  if (Array.isArray(expected.summaryMismatches) && expected.summaryMismatches.length) {
    // Решение владельца (15.12.2026): расхождение итогов шапки — предупреждение, не запрет.
    // Главная проверка — ни одна строка выписки не потеряна (UNRECOGNIZED_ROWS).
    fail('SOURCE_SUMMARY_MISMATCH', 'warning',
      `Итоги по типам операций не совпадают с шапкой выписки: ${expected.summaryMismatches.map((m) => m.operation).join(', ')}`,
      null, expected.summaryMismatches.length);
  }
  if (expected.reconciliationComplete === false) {
    fail('RECONCILIATION_INCOMPLETE', 'warning', 'В выписке нет начального остатка: остаток не сверялся, сверены итоги по типам операций');
  }

  // Сверка цепочкой (js/statement-chain.js).
  const ru = (iso) => (iso ? iso.split('-').reverse().join('.') : '');
  const chain = expected.chain?.status;
  if (chain === 'first') {
    fail('FIRST_STATEMENT', 'warning', 'Первая выписка этого счёта: остатка на начало в ней нет, сверка начнётся со следующей выписки');
  } else if (chain === 'gap') {
    fail('CHAIN_GAP', 'error', `Нет выписки за ${ru(expected.chain.from)}–${ru(expected.chain.to)}: остаток на начало взять неоткуда. Сначала запишите выписку за эти дни`);
  } else if (chain === 'overlap') {
    fail('CHAIN_OVERLAP', 'error', `Период пересекается с уже записанной выпиской ${ru(expected.chain.from)}–${ru(expected.chain.to)}. Возьмите выписку, которая начинается на следующий день после неё`);
  } else if (chain === 'unknown') {
    fail('CHAIN_UNKNOWN', 'error', 'Не удалось прочитать прошлые импорты из таблицы: остаток на начало взять неоткуда. Повторите позже');
  }

  if (expected.periodStart && expected.periodEnd) {
    const outside = transactions.filter((t) => t.date < expected.periodStart || t.date > expected.periodEnd);
    if (outside.length) {
      fail('OUT_OF_PERIOD', 'warning', 'Есть операции вне периода выписки',
        `${expected.periodStart}..${expected.periodEnd}`, outside.length);
    }
  }

  const hasErrors = checks.some((c) => c.severity === 'error');
  return {
    // false — импорт нельзя завершать автоматически, нужно решение пользователя
    canAutoComplete: !hasErrors,
    checks,
    totals: {
      count: transactions.length,
      debit,
      credit,
      calculatedClosing,
      balanceMismatch,
    },
  };
}
