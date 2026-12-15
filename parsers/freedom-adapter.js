import { parseFreedomPages, extractFreedomStatementInfo } from './freedom.js';

/**
 * Conservative defaults for Freedom's source labels. Ambiguous transfers stay
 * Transfer (never silently become income/expense); obvious refunds and broker
 * funding are distinguished using the bank-provided details.
 */
export function classifyFreedomOperation(row) {
  const label = row.SourceOperationType;
  const details = row.Description.toLocaleLowerCase('ru');
  if (label === 'Покупка') {
    if (row.Direction === 'Credit' || /возврат|отмена покупки/.test(details)) return 'Refund';
    return 'Expense';
  }
  if (label === 'Пополнение') {
    if (/между своими счетами|перевод вклада/.test(details)) return 'Transfer';
    return 'Income';
  }
  if (label === 'Перевод') {
    if (/брокерск|брокерского счета|пополнения брокерского/.test(details)) return 'Investment';
    return 'Transfer';
  }
  return null;
}

export function parseFreedomStatement(pages) {
  const info = extractFreedomStatementInfo(pages);
  const missing = ['accountNumber', 'periodStart', 'periodEnd', 'closingBalance']
    .filter((key) => info[key] == null);
  if (missing.length) throw new Error(`Не удалось прочитать данные шапки выписки Freedom Bank: ${missing.join(', ')}. Импорт остановлен.`);

  const result = parseFreedomPages(pages);
  const parsed = [], unmapped = [];
  for (const row of result.transactions) {
    const type = classifyFreedomOperation(row);
    if (!type) {
      unmapped.push({ sourceRowNumber: row.SourceRowNumber, sourceOperationType: row.SourceOperationType });
      continue;
    }
    parsed.push({
      bank: 'Freedom', accountId: info.accountNumber, date: row.Date, time: null,
      amount: row.Amount, currency: row.Currency, direction: row.Direction,
      type, description: row.Description, sourceTransactionId: null,
    });
  }

  // Итоги шапки по типам операций — единственная сверка, которую даёт эта выписка.
  // «Сумма в обработке» сверяется с отложенными строками; тип, который есть в таблице,
  // но не указан в шапке, тоже считается расхождением.
  const pendingMinor = result.pendingRows.reduce((s, r) => s + (r.Direction === 'Debit' ? -r.AmountMinor : r.AmountMinor), 0);
  const actualByOperation = { ...result.totalsByOperation };
  if (result.pendingRows.length) actualByOperation['Сумма в обработке'] = pendingMinor;
  const summaryMissing = Object.keys(info.summaryByOperation).length === 0;
  const summaryMismatches = [];
  if (!summaryMissing) {
    const labels = new Set([...Object.keys(info.summaryByOperation), ...Object.keys(actualByOperation)]);
    for (const label of labels) {
      const expectedMinor = info.summaryByOperation[label] ?? null;
      const actualMinor = actualByOperation[label] ?? null;
      if (expectedMinor !== actualMinor) summaryMismatches.push({ operation: label, expectedMinor, actualMinor });
    }
  }
  const warnings = [...result.warnings];
  for (const mismatch of summaryMismatches) warnings.push({
    code: 'SUMMARY_MISMATCH', ...mismatch,
    message: `Итог «${mismatch.operation}» не совпадает с суммой извлечённых операций.`,
  });
  if (result.pendingRows.length) warnings.push({
    code: 'PENDING_OPERATIONS_EXCLUDED', count: result.pendingRows.length,
    message: 'Операции в обработке исключены из импорта до подтверждения банком.',
  });
  // This Freedom PDF prints a closing balance and category totals, but no opening
  // balance or independent debit/credit totals. Do not claim full reconciliation.
  warnings.push({
    code: 'INCOMPLETE_BALANCE_RECONCILIATION',
    message: 'В выписке отсутствует начальный остаток. Автоматическая сверка конечного баланса невозможна.',
  });

  const expected = {
    periodStart: info.periodStart, periodEnd: info.periodEnd,
    closingBalance: info.closingBalance,
    unrecognizedRowCount: result.warnings.length + unmapped.length,
    summaryMismatches,
    summaryMissing,
    reconciliationComplete: false,
  };
  return { parsed, expected, info, unmapped, warnings, summaryMismatches, rows: result.transactions, pendingRows: result.pendingRows, summary: result.summary, totalsByOperation: result.totalsByOperation };
}
