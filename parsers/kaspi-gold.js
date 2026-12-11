import { groupTextItems, detectHeader, resolveColumnPositions } from "../js/layout-engine.js";

// Column header aliases. "type" (Операция — Перевод/Покупка/Пополнение/...)
// and "description" (Детали — the counterparty / merchant text) are
// deliberately separate groups: Kaspi Gold's table has both columns, and
// conflating them would put the operation label into the description or
// vice versa.
const COLUMN_ALIASES = {
  date: ["Дата"],
  amount: ["Сумма"],
  type: ["Операция"],
  description: ["Детали", "Описание"]
};

// Kaspi Gold prints dates as dd.mm.yy (2-digit year).
const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{2})$/;

// Amounts are printed as "<sign> <digits with thousands spaces>[,dd] ₸".
// The sign is the authoritative source of Direction — never the operation
// label — because the same label (e.g. "Перевод") can occur for either a
// debit or, in principle, a credit.
const MONEY_RE = /^([+-])\s*([\d\s ]+(?:[.,]\d{1,2})?)\s*(₸|KZT)?$/;

function parseDate(text) {
  const m = text.match(DATE_RE);
  if (!m) return null;
  const [, dd, mm, yy] = m;
  const year = 2_000 + Number(yy);
  return `${year}-${mm}-${dd}`;
}

function parseAmount(text) {
  const m = text.match(MONEY_RE);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const digits = m[2].replace(/[\s ]/g, "").replace(",", ".");
  const value = Number(digits);
  if (!Number.isFinite(value)) return null;
  return {
    minorAbs: Math.round(value * 100),
    major: Math.abs(value),
    direction: sign < 0 ? "Debit" : "Credit",
    currencyRecognized: Boolean(m[3])
  };
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Parses positioned PDF.js items (per page: { pageNumber, items }) into
 * Kaspi Gold transaction rows.
 *
 * Fails closed:
 *  - throws if no page's table header can be found at all (unknown format);
 *  - throws if the header is found but zero transaction rows are produced;
 *  - returns `warnings` for individual lines that look like a transaction
 *    start (a date in the date column) but could not be fully parsed,
 *    rather than silently dropping or guessing their values.
 *
 * This is a draft/extraction result only: the caller (Import Manager, per
 * the TZ's Извлечение → Проверка → Черновик → Подтверждение pipeline) is
 * responsible for validation, duplicate checks and user confirmation before
 * anything reaches Transactions.
 */
export function parseKaspiGoldPages(pages, options = {}) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error("PDF не содержит страниц.");
  }

  // Kaspi Gold does not repeat the table header on continuation pages
  // (page 1 is a balance certificate with no table at all; the table then
  // runs across pages 2-4 with one header on page 2). So column positions
  // are resolved once, from whichever page has the header, and reused for
  // every later page that has no header of its own.
  let columns = null;
  const tableLines = [];

  for (const page of pages) {
    const lines = groupTextItems(page.items, options.layout);
    const headerIndex = detectHeader(lines, COLUMN_ALIASES);

    let startIndex;
    if (headerIndex >= 0) {
      const resolved = resolveColumnPositions(lines[headerIndex].cells, COLUMN_ALIASES);
      const unresolved = Object.entries(resolved).filter(([, x]) => x === null);
      if (unresolved.length) {
        throw new Error(
          `Не удалось определить колонки таблицы на странице ${page.pageNumber}: ${unresolved.map(([k]) => k).join(", ")}.`
        );
      }
      columns = resolved;
      startIndex = headerIndex + 1;
    } else if (columns) {
      startIndex = 0; // continuation page: no header, reuse columns from an earlier page
    } else {
      continue; // page without a transactions table at all (e.g. the balance certificate)
    }

    for (let i = startIndex; i < lines.length; i++) {
      tableLines.push({ page: page.pageNumber, line: lines[i] });
    }
  }

  if (!columns) {
    throw new Error("Не найден заголовок таблицы Kaspi Gold. Формат PDF не подтверждён этим парсером.");
  }

  // Threshold separating "Операция"/"Детали" content from "Дата"/"Сумма"
  // content: used to decide whether a line with no date is a genuine
  // continuation of the current row's description (printed under the
  // Операция/Детали columns) or unrelated page furniture printed under the
  // Дата/Сумма columns (e.g. footnotes, section headings), which must never
  // be appended to a transaction.
  const continuationMinX = (columns.amount + columns.type) / 2;
  const dateColumnTolerance = 25;

  const rows = [];
  const warnings = [];
  let current = null;
  const flush = () => {
    if (current) rows.push(current);
    current = null;
  };

  for (const { page, line } of tableLines) {
    const cells = line.cells;
    if (!cells.length) continue;

    const leftCell = cells[0];
    const startsWithDate =
      DATE_RE.test(leftCell.text) && Math.abs(leftCell.x - columns.date) <= dateColumnTolerance;

    if (startsWithDate) {
      flush();

      if (cells.length !== 4) {
        warnings.push({ page, code: "UNEXPECTED_CELL_COUNT", sourceText: line.text });
        continue;
      }
      const [dateCell, amountCell, typeCell, descCell] = cells;
      const date = parseDate(dateCell.text);
      const amount = parseAmount(amountCell.text);

      if (!date || !amount || !typeCell.text.trim() || !descCell.text.trim()) {
        warnings.push({ page, code: "UNPARSED_TRANSACTION_LINE", sourceText: line.text });
        continue;
      }
      if (!amount.currencyRecognized) {
        warnings.push({ page, code: "CURRENCY_SYMBOL_NOT_RECOGNIZED", sourceText: line.text });
      }

      current = {
        SourceRowNumber: null,
        SourcePage: page,
        Date: date,
        Amount: amount.major.toFixed(2),
        AmountMinor: amount.minorAbs,
        Currency: "KZT",
        Direction: amount.direction,
        SourceOperationType: typeCell.text.trim(),
        Description: descCell.text.trim(),
        SourceTransactionID: "",
        ClassificationStatus: "Unclassified",
        SourceText: line.text,
        SourceContinuationText: ""
      };
    } else if (current && leftCell.x > continuationMinX) {
      // A line with no date, positioned under Операция/Детали: this is the
      // wrapped tail of the current row (observed in this document only as
      // a single word wrapped from the Операция column, e.g. "счет" from
      // "Перевод на свой счет"). Per the golden dataset's documented
      // convention, the wrapped text is folded into Description (and
      // tracked separately in SourceContinuationText) while
      // SourceOperationType keeps the bank's un-wrapped label.
      current.Description = `${current.Description} ${line.text}`.trim();
      current.SourceText = `${current.SourceText} ${line.text}`.trim();
      current.SourceContinuationText = current.SourceContinuationText
        ? `${current.SourceContinuationText} ${line.text}`
        : line.text;
    }
    // Any other line with no date, positioned under Дата/Сумма (e.g. page
    // footnotes, section headings reprinted on a later page) is page
    // furniture, not part of any transaction, and is intentionally ignored.
  }
  flush();

  rows.forEach((row, i) => {
    row.SourceRowNumber = i + 1;
  });

  if (!rows.length) {
    throw new Error("Заголовок найден, но операции не распознаны. Импорт остановлен.");
  }

  const credits = round2(
    rows.filter(r => r.Direction === "Credit").reduce((s, r) => s + r.AmountMinor, 0) / 100
  );
  const debits = round2(
    rows.filter(r => r.Direction === "Debit").reduce((s, r) => s + r.AmountMinor, 0) / 100
  );

  return {
    bank: "Kaspi",
    accountType: "Kaspi Gold",
    parserVersion: "0.2.0",
    transactions: rows,
    summary: { transactionCount: rows.length, credits, debits },
    warnings,
    importStatus: warnings.length ? "Review" : "Pending"
  };
}

// ---------------------------------------------------------------------------
// Statement header: period, account, balances and per-category totals printed
// above the transactions table on the first table page. These are the values
// the Validator reconciles the parsed rows against (ТЗ п. 9.3).
// ---------------------------------------------------------------------------

const SUMMARY_AMOUNT_RE = /^([+-])\s*([\d\s ]+(?:[.,]\d{1,2})?)\s*₸$/;
const BALANCE_LABEL_RE = /^Доступно на (\d{2}\.\d{2}\.\d{2})$/; // without the trailing colon: summary box, not the page header
const LEFT_BOX_MAX_X = 320; // the "Лимит на снятие наличности" box sits to the right of this and must be ignored

function minorToString(minor) {
  const abs = Math.abs(minor);
  return `${minor < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

function summaryAmount(text) {
  const m = text.match(SUMMARY_AMOUNT_RE);
  if (!m) return null;
  const minor = Math.round(Number(m[2].replace(/[\s ]/g, "").replace(",", ".")) * 100);
  return m[1] === "-" ? -minor : minor;
}

/**
 * Reads the statement header. Every field that cannot be found is returned
 * as null — callers that need a field (e.g. the import adapter) must treat
 * null as a failure, not as zero.
 */
export function extractStatementInfo(pages, options = {}) {
  const info = {
    periodStart: null,
    periodEnd: null,
    accountNumber: null,
    cardMask: null,
    openingBalance: null, // normalized decimal string with two fractional digits
    closingBalance: null,
    totalCredit: null,
    totalDebit: null,
    summaryLines: []
  };

  for (const page of pages) {
    const lines = groupTextItems(page.items, options.layout);
    let balanceLabels = 0;
    let inSummary = false;
    let creditMinor = 0;
    let debitMinor = 0;

    for (const line of lines) {
      const period = line.text.match(/за период с (\d{2})\.(\d{2})\.(\d{2}) по (\d{2})\.(\d{2})\.(\d{2})/);
      if (period && !info.periodStart) {
        info.periodStart = `20${period[3]}-${period[2]}-${period[1]}`;
        info.periodEnd = `20${period[6]}-${period[5]}-${period[4]}`;
      }
      const account = line.text.match(/Номер счета:\s*([A-Z]{2}\d{2}[A-Z0-9]+)/);
      if (account && !info.accountNumber) info.accountNumber = account[1];
      const card = line.text.match(/Номер карты:\s*(\*\d+)/);
      if (card && !info.cardMask) info.cardMask = card[1];

      const left = line.cells.filter(c => c.x < LEFT_BOX_MAX_X);
      if (left.length < 2) continue;
      const label = left[0].text;
      const amount = summaryAmount(left[left.length - 1].text);
      if (amount === null) continue;

      const bal = label.match(BALANCE_LABEL_RE);
      if (bal) {
        balanceLabels += 1;
        if (balanceLabels === 1) {
          info.openingBalance = minorToString(amount);
          inSummary = true;
        } else if (balanceLabels === 2) {
          info.closingBalance = minorToString(amount);
          inSummary = false;
          info.totalCredit = minorToString(creditMinor);
          info.totalDebit = minorToString(debitMinor);
        }
        continue;
      }
      if (inSummary) {
        info.summaryLines.push({ label, amount: minorToString(amount) });
        if (amount > 0) creditMinor += amount;
        else debitMinor += -amount;
      }
    }
    if (info.closingBalance !== null) break; // header found; later pages have no summary box
  }
  return info;
}