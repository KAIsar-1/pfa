/**
 * Разбор выписки Home Credit Bank (дебетовая и кредитная карта; шаблон один).
 * Только раскладка: шапка и строки таблицы. Типы операций и формат PFA — в homecredit-adapter.js.
 *
 * Таблица: Дата (дата + время под ней) | Детали операции | Сумма | Бонусы | MCC.
 * Заголовок таблицы есть только на первой странице, поэтому геометрия берётся с неё и применяется
 * ко всем страницам. Колонки «Бонусы» и «MCC» читаются как служебные и в операции не попадают.
 */

const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const AMOUNT_RE = /^([+\-−–]) ?(\d[\d ]*,\d{2}) ?(\S+)$/;
const FOOTER_RE = /Home Credit Bank.*БИК|БИК INLMKZKA/;

// Смещения колонок от левого края колонки «Детали операции» (пункты PDF).
const DATE_COLUMN_GAP = 8; // дата и время стоят левее колонки деталей
const DETAILS_WIDTH = 165; // строки деталей переносятся раньше этой ширины
const AMOUNT_RIGHT_LIMIT = 290; // правый край суммы; дальше — колонки «Бонусы» и «MCC»

const CURRENCY_BY_SYMBOL = { '₸': 'KZT', KZT: 'KZT' };

export const clean = (s) => String(s ?? '').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
const left = (item) => item.transform[4];
const right = (item) => item.transform[4] + item.width;
const cy = (item) => item.transform[5];

export function parseCents(text) {
  const m = /^(\d+),(\d{2})$/.exec(clean(text).replace(/ /g, ''));
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
}

export function formatCents(cents) {
  if (cents === null || cents === undefined) return null;
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export const toIsoDate = (ddmmyyyy) => ddmmyyyy.split('.').reverse().join('-');

function groupLines(items, tolerance = 2) {
  const sorted = [...items].sort((a, b) => cy(b) - cy(a));
  const lines = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - cy(item)) <= tolerance) last.items.push(item);
    else lines.push({ y: cy(item), items: [item] });
  }
  for (const line of lines) line.items.sort((a, b) => left(a) - left(b));
  return lines;
}

const lineText = (line) => line.items.map((i) => clean(i.str)).join(' ');

/** Заголовок таблицы: подпись «Детали операции» задаёт левый край колонки и верх тела таблицы. */
function findHeader(page) {
  const hits = page.items.filter((i) => clean(i.str).toLowerCase() === 'детали операции');
  if (!hits.length) return null;
  const top = hits.reduce((a, b) => (cy(b) > cy(a) ? b : a));
  const height = top.height || 10;
  return { detailsLeft: left(top), bodyTop: cy(top) - 2.2 * height };
}

/** Шапка выписки: IBAN, окончание карты, период, вид карты, доступный остаток. */
function readInfo(page, headerY) {
  const lines = groupLines(page.items.filter((i) => clean(i.str) && cy(i) > headerY)).map(lineText);
  let iban = null;
  let cardMask = null;
  let product = null;
  let period = null;
  let available = null;

  for (const line of lines) {
    iban ??= /IBAN:\s*(KZ[0-9A-Z]{18})/.exec(line)?.[1] ?? null;
    cardMask ??= /Номер карточки:\s*\d{6}\*+(\d{4})/.exec(line)?.[1] ?? null;
    const p = /по\s+([а-яё]+)\s+карте\s+за\s+период\s+с\s+(\d{2}\.\d{2}\.\d{4})\s+по\s+(\d{2}\.\d{2}\.\d{4})/i.exec(line);
    if (p) {
      product = { 'дебетовой': 'debit', 'кредитной': 'credit' }[p[1].toLowerCase()] ?? 'other';
      period = { start: toIsoDate(p[2]), end: toIsoDate(p[3]) };
    }
    const a = /Доступный остаток[^(]*\(\d{2}\.\d{2}\.\d{4}\)\s*[—–-]\s*(-?)(\d[\d ]*,\d{2})\s*(\S+)/.exec(line);
    if (a) {
      const cents = parseCents(a[2]);
      available = { cents: a[1] && cents ? -cents : cents, currency: CURRENCY_BY_SYMBOL[a[3]] ?? null };
    }
  }

  if (!iban) throw new Error('Не удалось прочитать данные шапки выписки Home Credit: не найден номер счёта (IBAN).');
  if (!period) throw new Error('Не удалось прочитать данные шапки выписки Home Credit: не найден период выписки.');
  return { iban, cardMask: cardMask ? `*${cardMask}` : null, product, periodStart: period.start, periodEnd: period.end, available };
}

/**
 * Страница → строки. Строка начинается с даты в левой колонке; всё ниже неё до следующей даты
 * (время, строки деталей, сумма, MCC) принадлежит ей. Текст выше первой даты на странице
 * — продолжение последней строки предыдущей страницы.
 */
function readPage(page, header, geometry, state) {
  const dateRight = geometry.detailsLeft - DATE_COLUMN_GAP;
  const detailsRight = geometry.detailsLeft + DETAILS_WIDTH;
  const body = page.items.filter((i) => clean(i.str) && cy(i) < header.bodyTop && !FOOTER_RE.test(clean(i.str)));

  let strays = 0;
  const cells = [];
  for (const item of body) {
    const text = clean(item.str);
    if (left(item) < dateRight) {
      if (DATE_RE.test(text)) cells.push({ kind: 'date', item, text });
      else if (TIME_RE.test(text)) cells.push({ kind: 'time', item, text });
      else strays += 1;
    } else if (left(item) < detailsRight) {
      cells.push({ kind: 'detail', item, text });
    } else if (right(item) <= geometry.detailsLeft + AMOUNT_RIGHT_LIMIT && AMOUNT_RE.test(text)) {
      cells.push({ kind: 'amount', item, text });
    } // остальное — «Бонусы» и «MCC»: служебные колонки
  }

  const anchors = cells.filter((c) => c.kind === 'date').sort((a, b) => cy(b.item) - cy(a.item));
  const rows = anchors.map((a) => ({
    page: page.pageNumber,
    y: cy(a.item),
    anchorHeight: a.item.height || 10,
    date: a.text,
    times: [],
    detail: [],
    amounts: [],
  }));

  for (const cell of cells) {
    if (cell.kind === 'date') continue;
    const y = cy(cell.item);
    const owner = [...rows].reverse().find((r) => r.y >= y - 2); // ближайшая дата выше
    const target = owner || state.last;
    if (!target) {
      strays += 1;
      continue;
    }
    if (cell.kind === 'time') target.times.push(cell.text);
    else if (cell.kind === 'amount') target.amounts.push(cell.text);
    else target.detail.push(cell.item);
  }

  if (rows.length) state.last = rows[rows.length - 1];
  return { rows, strays };
}

function finalizeRow(raw, n) {
  // Строки деталей: описание обычным шрифтом, последняя строка мелким шрифтом — категория банка.
  const lines = groupLines(raw.detail);
  const small = (line) => Math.max(...line.items.map((i) => i.height || 0)) < raw.anchorHeight * 0.9;
  const category = lines.filter(small).map(lineText).join(' ') || null;
  const description = clean(lines.filter((l) => !small(l)).map(lineText).join(' '));

  let sign = null;
  let cents = null;
  let currency = null;
  if (raw.amounts.length === 1) {
    const m = AMOUNT_RE.exec(raw.amounts[0]);
    sign = m[1] === '+' ? 'Credit' : 'Debit';
    cents = parseCents(m[2]);
    currency = CURRENCY_BY_SYMBOL[m[3]] ?? null;
  }
  const ok = DATE_RE.test(raw.date) && description !== '' && cents !== null && cents > 0 && raw.times.length <= 1;
  return {
    n,
    page: raw.page,
    date: raw.date,
    time: raw.times[0] ?? null,
    description,
    category,
    direction: sign,
    cents,
    currency,
    ok,
  };
}

/**
 * Читает все страницы. Бросает Error по-русски, если шапку прочитать нельзя.
 * Возвращает { info, rows, strays: [{ page, count }] }.
 */
export function readHomeCredit(pages) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('Не удалось прочитать выписку Home Credit: нет страниц.');
  const firstHeader = findHeader(pages[0]);
  if (!firstHeader) throw new Error('Не удалось прочитать данные шапки выписки Home Credit: таблица операций не найдена.');
  const info = readInfo(pages[0], firstHeader.bodyTop);

  const state = { last: null };
  const rawRows = [];
  const strays = [];
  pages.forEach((page, index) => {
    const own = index === 0 ? firstHeader : findHeader(page);
    const header = own ?? { bodyTop: Infinity };
    const result = readPage(page, header, firstHeader, state);
    rawRows.push(...result.rows);
    if (result.strays) strays.push({ page: page.pageNumber, count: result.strays });
  });

  return { info, rows: rawRows.map((raw, i) => finalizeRow(raw, i + 1)), strays };
}
