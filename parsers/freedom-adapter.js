import { parseFreedomPages, extractFreedomStatementInfo } from './freedom.js';
import { pagesText } from './text.js';

// Контракт парсера (docs/PARSER-SPEC.md, п. 3).
export const BANK = 'Freedom';
// Только первая страница и не по названию банка: «Freedom Bank» бывает в описаниях переводов
// в выписках других банков (Forte). Нужен БИК Freedom или название карты Freedom.
export const detect = (pages) => {
  const first = pagesText((pages ?? []).slice(0, 1));
  return /KSNVKZKA/.test(first) || /(super|deposit)\s*card|депозитн\S* карт/i.test(first);
};
export const parse = (pages) => parseFreedomStatement(pages);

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
    // Свои деньги: между своими счетами, со вклада, вывод своих средств с брокерского счёта.
    if (/между своими счетами|перевод вклада|own funds|withdrawal of client|cpsid/.test(details)) return 'Transfer';
    return 'Income';
  }
  if (label === 'Платеж') return row.Direction === 'Debit' ? 'Expense' : null;
  // Как у Kaspi: снятие наличных — перевод с карты в кошелёк, не расход.
  if (label === 'Снятие') return row.Direction === 'Debit' ? 'Transfer' : null;
  if (label === 'Другое') {
    // Вклад: положить или снять деньги со своего вклада — перевод между своими счетами.
    if (/вклад/.test(details)) return 'Transfer';
    return row.Direction === 'Credit' ? 'Income' : 'Expense';
  }
  if (label === 'Перевод') {
    if (/брокерск|nfbracc/.test(details)) return 'Investment';
    return 'Transfer';
  }
  return null;
}

/**
 * Freedom statement -> PFA records. A multi-currency card puts operations of all its accounts
 * (KZT, USD, …) in one table; each operation goes to the account of its currency from the cover.
 * Result: parsed (all accounts), accounts[] with expected values per account, and expected for the
 * whole file (used when there is only the KZT account).
 */
export function parseFreedomStatement(pages) {
  const info = extractFreedomStatementInfo(pages);
  const missing = ['accountNumber', 'periodStart', 'periodEnd', 'closingBalance']
    .filter((key) => info[key] == null);
  if (missing.length) throw new Error(`Не удалось прочитать данные шапки выписки Freedom Bank: ${missing.join(', ')}. Импорт остановлен.`);

  const result = parseFreedomPages(pages);
  const accountOf = new Map(info.accounts.map((a) => [a.currency, a]));
  const parsed = [], unmapped = [];
  const warnings = [...result.warnings];
  for (const row of result.transactions) {
    const account = accountOf.get(row.Currency);
    if (!account) {
      warnings.push({ page: row.SourcePage, code: 'UNSUPPORTED_CURRENCY', currency: row.Currency, sourceText: row.SourceText,
        message: `Операция в валюте ${row.Currency}, а счёта в этой валюте в шапке выписки нет.` });
      continue;
    }
    const type = classifyFreedomOperation(row);
    if (!type) {
      unmapped.push({ sourceRowNumber: row.SourceRowNumber, sourceOperationType: row.SourceOperationType });
      continue;
    }
    parsed.push({
      bank: 'Freedom', accountId: account.accountNumber, date: row.Date, time: null,
      amount: row.Amount, currency: row.Currency, direction: row.Direction,
      type, description: row.Description, sourceTransactionId: null,
    });
  }

  // Cover totals are in ₸ for the whole card: operations in another currency are converted by the
  // bank at its own rate, which the statement does not print. A label whose difference is exactly a
  // foreign total times one common rate (±1 ₸ per operation) is explained by that conversion.
  const pendingAbs = result.pendingRows.reduce((s, r) => s + r.AmountMinor, 0);
  const actualByOperation = { ...(result.totalsByCurrency.KZT ?? {}) };
  const expectedByOperation = { ...info.summaryByOperation };
  if ('Сумма в обработке' in expectedByOperation) {
    expectedByOperation['Сумма в обработке'] = Math.abs(expectedByOperation['Сумма в обработке']);
    actualByOperation['Сумма в обработке'] = pendingAbs;
  }
  const foreign = Object.keys(result.totalsByCurrency).filter((c) => c !== 'KZT' && accountOf.has(c));
  const foreignTotals = foreign.length === 1 ? result.totalsByCurrency[foreign[0]] : {};
  const foreignCount = {};
  for (const row of result.transactions) if (row.Currency === foreign[0]) foreignCount[row.SourceOperationType] = (foreignCount[row.SourceOperationType] ?? 0) + 1;
  const summaryMissing = Object.keys(info.summaryByOperation).length === 0;
  const differences = [];
  if (!summaryMissing) {
    const labels = new Set([...Object.keys(expectedByOperation), ...Object.keys(actualByOperation), ...Object.keys(foreignTotals)]);
    for (const label of labels) {
      const expectedMinor = expectedByOperation[label] ?? null;
      const actualMinor = actualByOperation[label] ?? (expectedMinor === null ? null : 0);
      if (expectedMinor !== actualMinor) differences.push({ operation: label, expectedMinor, actualMinor });
    }
  }
  const withForeign = differences.filter((d) => d.expectedMinor !== null && foreignTotals[d.operation]);
  const base = withForeign.sort((a, b) => Math.abs(foreignTotals[b.operation]) - Math.abs(foreignTotals[a.operation]))[0];
  const rate = base ? (base.expectedMinor - base.actualMinor) / foreignTotals[base.operation] : null;
  const explained = (d) => rate > 0 && d.expectedMinor !== null && foreignTotals[d.operation]
    && Math.abs(d.expectedMinor - d.actualMinor - rate * foreignTotals[d.operation]) <= 100 * foreignCount[d.operation];
  const summaryMismatches = differences.filter((d) => !explained(d));
  const convertedOperations = differences.filter(explained).map((d) => d.operation);

  for (const mismatch of summaryMismatches) warnings.push({
    code: 'SUMMARY_MISMATCH', ...mismatch,
    message: `Итог «${mismatch.operation}» не совпадает с суммой извлечённых операций.`,
  });
  if (result.pendingRows.length) warnings.push({
    code: 'PENDING_OPERATIONS_EXCLUDED', count: result.pendingRows.length,
    message: 'Операции в обработке исключены из импорта до подтверждения банком.',
  });

  const unrecognizedRowCount = warnings.filter((w) => ['UNPARSED_TRANSACTION_LINE', 'UNSUPPORTED_CURRENCY'].includes(w.code)).length + unmapped.length;
  const expected = {
    periodStart: info.periodStart, periodEnd: info.periodEnd,
    closingBalance: info.closingBalance,
    unrecognizedRowCount,
    summaryMismatches,
    summaryMissing,
    reconciliationComplete: false,
  };
  // Accounts that have operations in this file (an empty EUR account is not shown). The KZT account
  // carries the checks of the whole file; others only their own balance and period.
  const used = new Set(parsed.map((p) => p.currency));
  const accounts = info.accounts.filter((a) => used.has(a.currency)).sort((a, b) => Number(b.currency === 'KZT') - Number(a.currency === 'KZT')).map((a) => ({
    ...a,
    expected: a.currency === 'KZT' ? expected : { periodStart: info.periodStart, periodEnd: info.periodEnd, closingBalance: a.closingBalance, unrecognizedRowCount: 0, reconciliationComplete: false },
  }));
  return { parsed, expected, info, accounts, unmapped, warnings, summaryMismatches, convertedOperations, rate,
    rows: result.transactions, pendingRows: result.pendingRows, summary: result.summary, totalsByOperation: result.totalsByOperation };
}
