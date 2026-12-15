/**
 * Разбор выписки Halyk (карточный счёт, мультивалютный договор).
 * Только раскладка: шапка, колонки, строки таблицы. Типы операций и формат PFA — в halyk-adapter.js.
 *
 * Строки таблицы собираются по координатам. Колонки определяются по заголовку таблицы на
 * каждой странице (ближайший центр колонки), поэтому код не привязан к абсолютным позициям.
 */

const DATE_RE = /^\d{2}\.\d{2}\.\d{4}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const FOOTER_RE = /^(Выписка по счету:|Выписка действительна|Место печати)/;

// Подписи колонок в заголовке таблицы (строчными). У колонок с датами берётся вторая строка заголовка.
const HEADER_LABELS = {
  date1: 'проведения',
  date2: 'обработки',
  desc: 'описание операции',
  sum: 'сумма',
  cur: 'валюта',
  inc: 'приход в',
  exp: 'расход в',
  comm: 'комиссия',
  card: '№ карточки/счета',
};
const COLUMNS = Object.keys(HEADER_LABELS);

export const clean = (s) => String(s ?? '').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
const cx = (item) => item.transform[4] + item.width / 2;
const cy = (item) => item.transform[5];

/** '-14 877,47' → -1487747 (целые тиыны); не денежная строка → null. */
export function parseMoney(text) {
  const m = /^(-?)(\d+),(\d{2})$/.exec(clean(text).replace(/ /g, '').replace('−', '-'));
  if (!m) return null;
  const value = Number(m[2]) * 100 + Number(m[3]);
  return m[1] && value ? -value : value;
}

/** -1487747 → '-14877.47'. */
export function formatCents(cents) {
  if (cents === null || cents === undefined) return null;
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export const toIsoDate = (ddmmyyyy) => ddmmyyyy.split('.').reverse().join('-');

/** Элементы одной визуальной строки (допуск по y) → строки, сверху вниз, слева направо. */
function groupLines(items, tolerance = 2) {
  const sorted = [...items].sort((a, b) => cy(b) - cy(a));
  const lines = [];
  for (const item of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - cy(item)) <= tolerance) last.items.push(item);
    else lines.push({ y: cy(item), items: [item] });
  }
  for (const line of lines) line.items.sort((a, b) => a.transform[4] - b.transform[4]);
  return lines;
}

const lineText = (line) => line.items.map((i) => clean(i.str)).join(' ');

/** Заголовок таблицы на странице: центры колонок и граница между шапкой и телом таблицы. */
function findHeader(page) {
  const centers = {};
  let yDesc = null;
  let height = 8;
  for (const [column, label] of Object.entries(HEADER_LABELS)) {
    const hits = page.items.filter((i) => clean(i.str).toLowerCase() === label);
    if (!hits.length) return null;
    const top = hits.reduce((a, b) => (cy(b) > cy(a) ? b : a));
    centers[column] = cx(top);
    if (column === 'desc') {
      yDesc = cy(top);
      height = top.height || 8;
    }
  }
  const xs = COLUMNS.map((c) => centers[c]);
  if (xs.some((x, i) => i > 0 && x <= xs[i - 1])) return null;
  // Заголовок занимает до трёх строк вокруг yDesc; всё ниже — тело таблицы.
  return { centers, bottom: yDesc - 1.3 * height, lineGap: 1.3 * height };
}

const columnOf = (item, centers) => {
  const x = cx(item);
  let best = COLUMNS[0];
  for (const column of COLUMNS) {
    if (Math.abs(x - centers[column]) < Math.abs(x - centers[best])) best = column;
  }
  return best;
};

const isFooter = (item) => {
  const text = clean(item.str);
  return FOOTER_RE.test(text) || (cy(item) < 60 && /^\d{1,3}$/.test(text));
};

/** Шапка выписки (первая страница, выше таблицы). */
function readInfo(page, header) {
  const lines = groupLines(page.items.filter((i) => clean(i.str) && cy(i) > header.bottom)).map(lineText);
  const accounts = [];
  let opening = null;
  let closing = null;
  let period = null;
  let cardMask = null;

  const readBalances = (text) => {
    const map = {};
    for (const m of text.matchAll(/(-?\d[\d ]*,\d{2})\s+([A-Z]{3})/g)) map[m[2]] = parseMoney(m[1]);
    return map;
  };

  for (const line of lines) {
    for (const m of line.matchAll(/Номер счета\s+([A-Z]{3}):\s*(KZ[0-9A-Z]{18})/g)) {
      if (!accounts.some((a) => a.currency === m[1])) accounts.push({ currency: m[1], accountNumber: m[2] });
    }
    const p = /Период выписки:\s*с\s*(\d{2}\.\d{2}\.\d{4})\s*по\s*(\d{2}\.\d{2}\.\d{4})/.exec(line);
    if (p) period = { start: toIsoDate(p[1]), end: toIsoDate(p[2]) };
    const c = /Номер карточки:\s*(\*\d{4})/.exec(line);
    if (c) cardMask = c[1];
    const o = /Входящий остаток:\s*(.+)$/.exec(line);
    if (o) opening = readBalances(o[1]);
    const e = /Исходящий остаток:\s*(.+)$/.exec(line);
    if (e) closing = readBalances(e[1]);
  }

  if (!accounts.length) throw new Error('Не удалось прочитать данные шапки выписки Halyk: не найден номер счёта.');
  if (!period) throw new Error('Не удалось прочитать данные шапки выписки Halyk: не найден период выписки.');
  return { accounts, opening, closing, periodStart: period.start, periodEnd: period.end, cardMask };
}

/**
 * Одна страница → строки таблицы. Описание операции переносится на несколько строк и может
 * стоять выше, на уровне или ниже строки с датой: описание группируется в блоки по шагу строк,
 * блок привязывается к строке, чью дату он охватывает. Блок выше первой даты страницы — продолжение
 * последней строки предыдущей страницы.
 */
function readPage(page, header, state) {
  const body = page.items.filter((i) => clean(i.str) && cy(i) < header.bottom && !isFooter(i));
  const withColumn = body.map((item) => ({ item, column: columnOf(item, header.centers) }));
  const used = new Set();
  let strays = 0;

  // Итоги «Всего:» — строки с кодом валюты в колонке даты.
  const totals = [];
  for (const entry of withColumn) {
    if (entry.column !== 'date1') continue;
    const text = clean(entry.item.str);
    if (text === 'Всего:') used.add(entry);
    if (!CURRENCY_RE.test(text)) continue;
    used.add(entry);
    const sameLine = withColumn.filter((o) => Math.abs(cy(o.item) - cy(entry.item)) <= 2 && ['inc', 'exp', 'comm'].includes(o.column));
    const pick = (column) => {
      const hit = sameLine.find((o) => o.column === column);
      if (hit) used.add(hit);
      return hit ? parseMoney(hit.item.str) : null;
    };
    totals.push({ currency: text, income: pick('inc'), expense: pick('exp'), commission: pick('comm') });
  }

  const anchors = withColumn
    .filter((e) => !used.has(e) && e.column === 'date1' && DATE_RE.test(clean(e.item.str)))
    .sort((a, b) => cy(b.item) - cy(a.item));
  anchors.forEach((a) => used.add(a));

  const rows = anchors.map((a) => ({
    page: page.pageNumber,
    y: cy(a.item),
    lo: cy(a.item),
    hi: cy(a.item),
    date: clean(a.item.str),
    desc: [],
    cells: Object.fromEntries(COLUMNS.filter((c) => c !== 'date1' && c !== 'desc').map((c) => [c, []])),
  }));

  // Описание: блоки строк с шагом не больше lineGap.
  const descEntries = withColumn.filter((e) => !used.has(e) && e.column === 'desc');
  descEntries.forEach((e) => used.add(e));
  const descLines = groupLines(descEntries.map((e) => e.item));
  const blocks = [];
  for (const line of descLines) {
    const last = blocks[blocks.length - 1];
    if (last && last.lo - line.y <= header.lineGap) {
      last.lines.push(line);
      last.lo = line.y;
    } else {
      blocks.push({ hi: line.y, lo: line.y, lines: [line] });
    }
  }
  for (const block of blocks) {
    const text = block.lines.map(lineText);
    const owners = rows.filter((r) => r.y >= block.lo - 2 && r.y <= block.hi + 2);
    if (owners.length === 1) {
      owners[0].desc.push(...text);
      owners[0].hi = Math.max(owners[0].hi, block.hi);
      owners[0].lo = Math.min(owners[0].lo, block.lo);
    } else if (!owners.length && state.last && (!rows.length || block.lo > rows[0].y + 2)) {
      state.last.desc.push(...text); // продолжение строки со страницы выше
    } else {
      strays += block.lines.length;
      owners.forEach((r) => { r.bad = true; });
    }
  }

  // Остальные ячейки: та же линия, иначе полоса описания, иначе ближайшая дата выше.
  for (const entry of withColumn) {
    if (used.has(entry)) continue;
    const y = cy(entry.item);
    const owner =
      rows.find((r) => Math.abs(r.y - y) <= 2) ||
      rows.find((r) => y <= r.hi + 2 && y >= r.lo - 2) ||
      [...rows].reverse().find((r) => r.y >= y - 2);
    const target = owner || (rows.length === 0 || y > rows[0].y ? state.last : null);
    if (target) target.cells[entry.column].push({ y, x: entry.item.transform[4], text: clean(entry.item.str) });
    else strays += 1;
  }

  if (rows.length) state.last = rows[rows.length - 1];
  return { rows, totals, strays };
}

const cellText = (cells) =>
  [...cells].sort((a, b) => b.y - a.y || a.x - b.x).map((c) => c.text).join(' ');

function finalizeRow(raw, n) {
  const text = (column) => cellText(raw.cells[column]);
  const processed = text('date2');
  const amount = parseMoney(text('sum'));
  const income = parseMoney(text('inc'));
  const expense = parseMoney(text('exp'));
  const commission = parseMoney(text('comm'));
  const card = text('card');
  const accountNumber = /KZ[0-9A-Z]{18}/.exec(card)?.[0] ?? null;
  const accountCurrency = /\(([A-Z]{3})\)/.exec(card)?.[1] ?? null;
  const currencyText = text('cur');
  const description = clean(raw.desc.join(' '));
  const ok =
    !raw.bad &&
    DATE_RE.test(raw.date) &&
    DATE_RE.test(processed) &&
    description !== '' &&
    income !== null &&
    expense !== null &&
    commission !== null &&
    (currencyText === '' || CURRENCY_RE.test(currencyText));
  return {
    n,
    page: raw.page,
    date: raw.date,
    processed,
    description,
    amount,
    currency: currencyText || null,
    income,
    expense,
    commission,
    accountNumber,
    accountCurrency,
    ok,
  };
}

/**
 * Читает все страницы. Бросает Error по-русски, если шапку прочитать нельзя.
 * Возвращает { info, totals, rows, strays: [{ page, count }] }.
 */
export function readHalyk(pages) {
  if (!Array.isArray(pages) || !pages.length) throw new Error('Не удалось прочитать выписку Halyk: нет страниц.');
  const firstHeader = findHeader(pages[0]);
  if (!firstHeader) throw new Error('Не удалось прочитать данные шапки выписки Halyk: таблица операций не найдена.');
  const info = readInfo(pages[0], firstHeader);

  const state = { last: null };
  const rawRows = [];
  const totals = [];
  const strays = [];
  let header = firstHeader;
  for (const page of pages) {
    header = findHeader(page) || { centers: header.centers, bottom: Infinity, lineGap: header.lineGap };
    const result = readPage(page, header, state);
    rawRows.push(...result.rows);
    totals.push(...result.totals);
    if (result.strays) strays.push({ page: page.pageNumber, count: result.strays });
  }
  const rows = rawRows.map((raw, i) => finalizeRow(raw, i + 1));
  return { info, totals, rows, strays };
}
