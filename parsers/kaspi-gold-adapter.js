import { parseKaspiGoldPages, extractStatementInfo } from "./kaspi-gold.js";
import { pagesText } from "./text.js";

// Контракт парсера (docs/PARSER-SPEC.md, п. 3).
export const BANK = "Kaspi";
// Только первая страница: «Kaspi Bank» встречается в описаниях переводов в выписках других банков.
export const detect = (pages) => /kaspi gold/i.test(pagesText((pages ?? []).slice(0, 1)));
export const parse = (pages) => parseKaspiGoldStatement(pages);

/**
 * Maps the bank's own operation label (SourceOperationType) to the canonical
 * TYPE from js/types.js. This is a DEFAULT, kept in one visible table because
 * it encodes a business decision, not a parsing fact:
 *
 *  - "Перевод" is a person-to-person transfer; it is deliberately NOT treated
 *    as a transfer between the user's own accounts (ТЗ п. 10.2, п. 12.1).
 *  - "Пополнение" is mapped to Income only because the statement gives no way
 *    to tell a top-up from the user's own other-bank card from a payment from
 *    another person. The user can reclassify after confirmation.
 *
 *  - "Снятие" is a cash withdrawal: the money only moves from the card to the wallet,
 *    so it is a transfer. The user links it to the «Наличные» account in «Требуют проверки».
 *
 * A label that is not in this table is NOT guessed: the row is reported in
 * `unmapped` and blocks automatic completion of the import.
 */
export const DEFAULT_TYPE_MAP = Object.freeze({
  "Покупка": "Expense",
  "Пополнение": "Income",
  "Перевод": "Transfer",
  "Перевод на свой": "Transfer",
  "Снятие": "Transfer"
});

/**
 * Parses Kaspi Gold PDF pages into everything js/import-queue.js needs:
 *   parsed   -> ParsedTransaction[] (js/types.js contract)
 *   expected -> statement data for validateImport()
 *   unmapped / warnings -> anything the adapter could not map or parse
 *
 * Fails closed: throws when the account number or the statement totals
 * cannot be read from the PDF, because without them the import could not be
 * reconciled and would look successful while unchecked.
 *
 * @param {Array<{pageNumber:number, items:Array}>} pages PDF.js per-page items
 * @param {{expectedTransactionCount?:number, typeMap?:Object}} [options]
 *        expectedTransactionCount — the PDF does not print a row count; pass
 *        it when it is known (e.g. from a golden dataset).
 */
export function parseKaspiGoldStatement(pages, { expectedTransactionCount, typeMap = DEFAULT_TYPE_MAP } = {}) {
  const info = extractStatementInfo(pages);

  const missing = ["accountNumber", "periodStart", "openingBalance", "closingBalance", "totalCredit", "totalDebit"]
    .filter(k => info[k] === null);
  if (missing.length) {
    throw new Error(`Не удалось прочитать данные шапки выписки: ${missing.join(", ")}. Импорт остановлен.`);
  }

  const result = parseKaspiGoldPages(pages);
  info.parserVersion = `kaspi-gold/${result.parserVersion}`;

  const parsed = [];
  const unmapped = [];
  for (const row of result.transactions) {
    const type = typeMap[row.SourceOperationType];
    if (!type) {
      unmapped.push({ sourceRowNumber: row.SourceRowNumber, sourceOperationType: row.SourceOperationType });
      continue;
    }
    parsed.push({
      bank: "Kaspi",
      accountId: info.accountNumber,
      date: row.Date,
      time: null,
      amount: row.Amount,
      currency: row.Currency,
      direction: row.Direction,
      type,
      description: row.Description,
      sourceTransactionId: row.SourceTransactionID === "" ? null : row.SourceTransactionID
    });
  }

  const expected = {
    totalDebit: info.totalDebit,
    totalCredit: info.totalCredit,
    openingBalance: info.openingBalance,
    closingBalance: info.closingBalance,
    periodStart: info.periodStart,
    periodEnd: info.periodEnd,
    // Rows the parser or the adapter could not turn into an operation count as
    // unrecognized, which blocks automatic completion (ТЗ п. 9.3).
    unrecognizedRowCount: result.warnings.length + unmapped.length
  };
  if (expectedTransactionCount != null) expected.transactionCount = expectedTransactionCount;

  return { parsed, expected, info, unmapped, warnings: result.warnings, rows: result.transactions };
}
