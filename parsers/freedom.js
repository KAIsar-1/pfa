import { groupTextItems, detectHeader, resolveColumnPositions } from '../js/layout-engine.js';

const ALIASES = {
  date: ['Дата'], amount: ['Сумма'],
  type: ['Операция'], description: ['Детали', 'Описание'],
};
const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
// Покупка за рубежом печатается в валюте покупки: ¥, £, ₩ и т. п. (17.12.2026) — знак валюты любой.
const MONEY_RE = /^([+-])\s*([\d,]+(?:\.\d{1,2})?)\s*(?:[A-Z]{3}|[^\d\s,.+-]{1,3})?$/i;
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
  const m = String(s).replace(/\s/g, '').match(/^([+-]?)([\d,]+(?:\.\d{1,2})?)₸?$/);
  if (!m) return null;
  const n = Math.round(Number(m[2].replace(/,/g, '')) * 100) * (m[1] === '-' ? -1 : 1);
  return Number.isSafeInteger(n) ? n : null;
}
function nearest(anchors, line) {
  let best = null;
  for (const a of anchors) if (!best || Math.abs(a.line.y - line.y) < Math.abs(best.line.y - line.y)) best = a;
  return best;
}
function clean(s) { return String(s ?? '').replace(/\s+/g, ' ').trim(); }

/** Extracts Freedom Super Card statement metadata from the cover page. */
export function extractFreedomStatementInfo(pages, { layout } = {}) {
  const info = { periodStart: null, periodEnd: null, accountNumber: null, closingBalance: null, currency: null, cardType: null, parserVersion: null, accounts: [], summaryByOperation: {} };
  const all = pages.flatMap((p) => groupTextItems(p.items, layout).map((l) => l.text));
  const text = all.join('\n');
  // Карта Freedom: Super Card или Deposit card — от неё зависит вид карточки счёта.
  info.cardType = /super\s*card/i.test(text) ? 'supercard' : /deposit\s*card|депозитн\S* карт/i.test(text) ? 'deposit' : null;
  info.parserVersion = `freedom-${info.cardType ?? 'card'}/1.1`;
  const cardMatch = text.match(/Номер карты:\s*\*+\s*(\d{4})/i);
  info.cardMask = cardMatch ? `*${cardMatch[1]}` : null;
  const period = text.match(/за период\s+с\s+(\d{2}\.\d{2}\.\d{4})\s+по\s+(\d{2}\.\d{2}\.\d{4})/i);
  if (period) { info.periodStart = parseDate(period[1]); info.periodEnd = parseDate(period[2]); }

  // A multi-currency card has one account per currency on the cover: «KZ…KZT KZT 1,000.00 ₸»,
  // «KZ…USD USD 10.00 $». The main (KZT) account stays in accountNumber/closingBalance.
  const seen = new Set();
  for (const page of pages.slice(0, 2)) {
    for (const line of groupTextItems(page.items, layout)) {
      const joined = line.cells.map((c) => c.text).join(' ');
      for (const m of joined.matchAll(/(KZ[A-Z0-9]{16,})\s+([A-Z]{3})\s+([\d,]+\.\d{2})/g)) {
        const [, accountNumber, currency, amount] = m;
        if (seen.has(currency)) continue;
        seen.add(currency);
        info.accounts.push({ currency, accountNumber, closingBalance: Number(amount.replace(/,/g, '')).toFixed(2) });
      }
    }
  }
  const main = info.accounts.find((a) => a.currency === 'KZT');
  if (main) { info.accountNumber = main.accountNumber; info.closingBalance = main.closingBalance; info.currency = 'KZT'; }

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

/**
 * Parses the positioned text layer of Freedom Bank's Super Card PDF.
 *
 * In this PDF every cell of a row is centred vertically: a long description, a two-line
 * operation label («Сумма в / обработке») and sometimes the amount sit on lines above and
 * below the line with the date. Each such line is therefore given to the date line nearest
 * to it on the same page, not to the row printed before it.
 */
export function parseFreedomPages(pages, { layout } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) throw new Error('PDF не содержит страниц.');
  let columns = null;
  const pageBlocks = [];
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
    pageBlocks.push({ page: page.pageNumber, columns, lines: lines.slice(start) });
  }
  if (!columns) throw new Error('Не найден заголовок таблицы Freedom Bank. Формат PDF не подтверждён.');

  const rows = [], pendingRows = [], warnings = [];
  const FOOTER_RE = /^(Подлинность справки|https?:\/\/|По курсу, установленному Банком)/i;
  const MAX_DISTANCE = 60;
  for (const { page, columns: cols, lines } of pageBlocks) {
    // Freedom's 'Детали' header is centered farther right than the actual body text.
    const continuationX = cols.type + 45;
    const isDateCell = (c) => DATE_RE.test(c.text) && Math.abs(c.x - cols.date) <= 30;
    // Lines of one row are at most ~13 pt apart; rows are separated by a wider gap (≥ 19 pt).
    // Group the page into such blocks; each block normally holds exactly one date line.
    const ROW_GAP = 16;
    const body = lines.filter((line) => line.cells.length && !FOOTER_RE.test(line.text));
    const blocks = [];
    for (const line of body) {
      const last = blocks.at(-1);
      if (last && last.at(-1).y - line.y <= ROW_GAP) last.push(line);
      else blocks.push([line]);
    }
    const anchors = [];
    const loose = [];
    for (const block of blocks) {
      const own = block.filter((line) => line.cells.some(isDateCell)).map((line) => ({ line, parts: [line] }));
      anchors.push(...own);
      for (const line of block) {
        if (line.cells.some(isDateCell)) continue;
        if (own.length) nearest(own, line).parts.push(line);
        else loose.push(line);
      }
    }
    if (!anchors.length) continue;
    for (const line of loose) {
      const a = nearest(anchors, line);
      if (Math.abs(a.line.y - line.y) <= MAX_DISTANCE) a.parts.push(line);
    }
    for (const { line, parts } of anchors) {
      parts.sort((p, q) => q.y - p.y);
      const cells = parts.flatMap((p) => p.cells);
      const dateCell = line.cells.find(isDateCell);
      const moneyCells = cells.filter((c) => c.x < cols.type - 5 && c.x > dateCell.x + 20 && parseMoney(c.text));
      // «Сумма в / обработке» на разрыве страницы (17.12.2026): «Сумма в» остаётся внизу страницы и прилипает
      // к строке выше, а «обработке» уходит на следующую страницу к своей дате. Половинки ставятся на место.
      const rawType = clean(cells.filter((c) => Math.abs(c.x - cols.type) <= 35 && c.x < continuationX).map((c) => c.text).join(' '));
      const typeText = /^обработке$/i.test(rawType) ? 'Сумма в обработке' : rawType.replace(/^(.+?)\s+Сумма в$/i, '$1');
      const currencyCell = cells.find((c) => /^[A-Z]{3}$/.test(c.text) && c.x < cols.type);
      const description = clean(cells.filter((c) => c.x >= continuationX).map((c) => c.text).join(' '));
      const sourceText = clean(parts.map((p) => p.text).join(' '));
      const date = parseDate(dateCell.text);
      const amount = moneyCells.length === 1 ? parseMoney(moneyCells[0].text) : null;
      const currency = currencyCell?.text;
      if (!date || !amount || !typeText || !currency) {
        warnings.push({ page, code: 'UNPARSED_TRANSACTION_LINE', sourceText });
        continue;
      }
      const row = {
        SourceRowNumber: null, SourcePage: page, Date: date, Amount: amount.amount,
        AmountMinor: amount.amountMinor, Currency: currency, Direction: amount.direction,
        SourceOperationType: typeText, Description: description,
        SourceTransactionID: '', SourceText: sourceText,
        SourceContinuationText: clean(parts.filter((p) => p !== line).map((p) => p.text).join(' ')),
      };
      if (/^Сумма в обработке$/i.test(typeText)) pendingRows.push(row);
      else rows.push(row);
    }
  }
  rows.forEach((r, i) => { r.SourceRowNumber = i + 1; });
  pendingRows.forEach((r, i) => { r.SourceRowNumber = i + 1; });
  if (!rows.length) throw new Error('Заголовок найден, но завершённые операции не распознаны.');
  // Totals by source label for each currency; totalsByOperation keeps the KZT ones.
  const totalsByCurrency = {};
  for (const row of rows) {
    const bucket = (totalsByCurrency[row.Currency] ??= {});
    bucket[row.SourceOperationType] = (bucket[row.SourceOperationType] ?? 0) + (row.Direction === 'Debit' ? -row.AmountMinor : row.AmountMinor);
  }
  const totalsByOperation = { ...(totalsByCurrency.KZT ?? {}) };
  return {
    bank: 'Freedom', accountType: 'Super Card', parserVersion: '1.0.0', transactions: rows,
    pendingRows, totalsByOperation, totalsByCurrency,
    summary: {
      transactionCount: rows.length,
      credits: round2(rows.filter(r => r.Direction === 'Credit').reduce((s, r) => s + r.AmountMinor, 0) / 100),
      debits: round2(rows.filter(r => r.Direction === 'Debit').reduce((s, r) => s + r.AmountMinor, 0) / 100),
    },
    warnings, importStatus: warnings.length ? 'Review' : 'Pending',
  };
}
