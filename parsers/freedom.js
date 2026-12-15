import { groupTextItems, detectHeader, resolveColumnPositions } from '../js/layout-engine.js';

const ALIASES = {
  date: ['Дата'], amount: ['Сумма'],
  type: ['Операция'], description: ['Детали', 'Описание'],
};
const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
const MONEY_RE = /^([+-])\s*([\d,]+(?:\.\d{1,2})?)\s*(?:₸|KZT)?$/i;
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

function parseDate(s) {
  if (!DATE_RE.test(s)) return null;
  const [d, m, y] = s.split('.');
  const date = new Date(`${y}-${m}-${d}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== `${y}-${m}-${d}` ? null : `${y}-${m}-${d}`;
}
function parseMoney(s) {
  const m = String(s).replace(/\s+/g, ' ').trim().match(MONEY_RE);
  if (!m) return null;
  const value = Number(m[2].replace(/,/g, ''));
  if (!Number.isFinite(value) || value <= 0) return null;
  return { amount: value.toFixed(2), amountMinor: Math.round(value * 100), direction: m[1] === '-' ? 'Debit' : 'Credit' };
}
function moneyFromSummary(s) {
  const m = String(s).replace(/\s/g, '').match(/^([+-])([\d,]+(?:\.\d{1,2})?)₸?$/);
  if (!m) return null;
  const n = Math.round(Number(m[2].replace(/,/g, '')) * 100) * (m[1] === '-' ? -1 : 1);
  return Number.isSafeInteger(n) ? n : null;
}
function clean(s) { return String(s ?? '').replace(/\s+/g, ' ').trim(); }

/** Extracts Freedom Super Card statement metadata from the cover page. */
export function extractFreedomStatementInfo(pages, { layout } = {}) {
  const info = { periodStart: null, periodEnd: null, accountNumber: null, closingBalance: null, currency: null, summaryByOperation: {} };
  const all = pages.flatMap((p) => groupTextItems(p.items, layout).map((l) => l.text));
  const text = all.join('\n');
  const accountMatch = text.match(/(KZ[A-Z0-9]{18,})\s+KZT\s+([\d,]+\.\d{2})\s*₸?/i);
  if (accountMatch) { info.accountNumber = accountMatch[1]; info.closingBalance = Number(accountMatch[2].replace(/,/g, '')).toFixed(2); info.currency = 'KZT'; }
  const period = text.match(/за период\s+с\s+(\d{2}\.\d{2}\.\d{4})\s+по\s+(\d{2}\.\d{2}\.\d{4})/i);
  if (period) { info.periodStart = parseDate(period[1]); info.periodEnd = parseDate(period[2]); }

  // The statement may contain several account currencies. Select the KZT account row,
  // because the transaction table in this statement is denominated in KZT.
  for (const page of pages) {
    const lines = groupTextItems(page.items, layout);
    for (const line of lines) {
      const joined = line.cells.map(c => c.text).join(' | ');
      const m = joined.match(/(KZ[A-Z0-9]{18,})\s*\|?\s*KZT\s*\|?\s*([\d,]+\.\d{2})\s*₸?/i);
      if (m) { info.accountNumber = m[1]; info.closingBalance = Number(m[2].replace(/,/g, '')).toFixed(2); info.currency = 'KZT'; }
    }
  }

  // The cover's summary is informational and can be reconciled by source operation label.
  const labels = ['Платеж', 'Перевод', 'Покупка', 'Снятие', 'Платеж по кредиту', 'Пополнение', 'Сумма в обработке', 'Погашение', 'Овердрафт', 'Другое'];
  for (const line of all) {
    for (const label of labels) {
      if (!line.toLocaleLowerCase('ru').startsWith(label.toLocaleLowerCase('ru'))) continue;
      const amountText = line.slice(label.length).replace(/\s/g, '');
      const amount = moneyFromSummary(amountText);
      if (amount !== null) info.summaryByOperation[label] = amount;
    }
  }
  return info;
}

/** Parses the positioned text layer of Freedom Bank's Super Card PDF. */
export function parseFreedomPages(pages, { layout } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) throw new Error('PDF не содержит страниц.');
  let columns = null;
  const tableLines = [];
  for (const page of pages) {
    const lines = groupTextItems(page.items, layout);
    const header = detectHeader(lines, ALIASES);
    let start;
    if (header >= 0) {
      const resolved = resolveColumnPositions(lines[header].cells, ALIASES);
      const missing = Object.entries(resolved).filter(([, x]) => x === null).map(([k]) => k);
      if (missing.length) throw new Error(`Не удалось определить колонки Freedom Bank: ${missing.join(', ')}.`);
      columns = resolved;
      start = header + 1;
    } else if (columns) start = 0;
    else continue;
    for (let i = start; i < lines.length; i++) tableLines.push({ page: page.pageNumber, line: lines[i] });
  }
  if (!columns) throw new Error('Не найден заголовок таблицы Freedom Bank. Формат PDF не подтверждён.');

  const rows = [], pendingRows = [], warnings = [];
  let current = null;
  let pendingHint = false;
  let orphanContinuation = '';
  const flush = () => { if (current) rows.push(current); current = null; };
  // Freedom's 'Детали' header is centered farther right than the actual body text.
  // Body descriptions begin roughly 60 pt after the 'Операция' column.
  const continuationX = columns.type + 45;
  for (const { page, line } of tableLines) {
    const cells = line.cells;
    if (!cells.length) continue;
    const dateCell = cells.find(c => DATE_RE.test(c.text) && Math.abs(c.x - columns.date) <= 30);
    if (dateCell) {
      flush();
      const at = (key, tolerance = 35) => cells.find(c => Math.abs(c.x - columns[key]) <= tolerance);
      const amountCell = at('amount', 50), typeCell = at('type');
      const currencyCell = cells.find(c => /^KZT$/i.test(c.text));
      const descriptionCells = cells.filter(c => c.x >= continuationX);
      const date = parseDate(dateCell.text);
      const amount = amountCell && parseMoney(amountCell.text);
      const sourceType = typeCell?.text || (pendingHint ? 'Сумма в обработке' : null);
      pendingHint = false;
      const currency = currencyCell?.text;
      const description = clean(`${orphanContinuation} ${descriptionCells.map(c => c.text).join(' ')}`);
      orphanContinuation = '';
      if (!date || !amount || !sourceType || !currency) {
        warnings.push({ page, code: 'UNPARSED_TRANSACTION_LINE', sourceText: line.text });
        continue;
      }
      if (currency !== 'KZT') {
        warnings.push({ page, code: 'UNSUPPORTED_CURRENCY', sourceText: line.text });
        continue;
      }
      const row = {
        SourceRowNumber: null, SourcePage: page, Date: date, Amount: amount.amount,
        AmountMinor: amount.amountMinor, Currency: currency, Direction: amount.direction,
        SourceOperationType: clean(sourceType), Description: description,
        SourceTransactionID: '', SourceText: line.text, SourceContinuationText: '',
      };
      if (row.SourceOperationType === 'Сумма в обработке') pendingRows.push(row);
      else current = row;
    } else if (/^Сумма в$/i.test(line.text)) {
      pendingHint = true;
    } else if (cells.some(c => c.x >= continuationX)) {
      const continuation = clean(cells.filter(c => c.x >= continuationX).map(c => c.text).join(' '));
      if (continuation && !/^(Подлинность справки|https?:\/\/|По курсу, установленному Банком)/i.test(continuation)) {
        if (current) {
          current.Description = clean(`${current.Description} ${continuation}`);
          current.SourceText = clean(`${current.SourceText} ${continuation}`);
          current.SourceContinuationText = clean(`${current.SourceContinuationText} ${continuation}`);
        } else {
          orphanContinuation = clean(`${orphanContinuation} ${continuation}`);
        }
      }
    }
  }
  flush();
  rows.forEach((r, i) => { r.SourceRowNumber = i + 1; });
  pendingRows.forEach((r, i) => { r.SourceRowNumber = i + 1; });
  if (!rows.length) throw new Error('Заголовок найден, но завершённые операции не распознаны.');
  const totalsByOperation = {};
  for (const row of rows) totalsByOperation[row.SourceOperationType] = (totalsByOperation[row.SourceOperationType] ?? 0) + (row.Direction === 'Debit' ? -row.AmountMinor : row.AmountMinor);
  return {
    bank: 'Freedom', accountType: 'Super Card', parserVersion: '1.0.0', transactions: rows,
    pendingRows, totalsByOperation,
    summary: {
      transactionCount: rows.length,
      credits: round2(rows.filter(r => r.Direction === 'Credit').reduce((s, r) => s + r.AmountMinor, 0) / 100),
      debits: round2(rows.filter(r => r.Direction === 'Debit').reduce((s, r) => s + r.AmountMinor, 0) / 100),
    },
    warnings, importStatus: warnings.length ? 'Review' : 'Pending',
  };
}
