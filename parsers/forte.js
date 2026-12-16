// Разбор выписки ForteBank «Выписка по карточному счету»: шапка и строки таблицы.
// Ничего не пишет, не ходит в сеть, без OCR. Вход: pages из js/pdf-engine.js.
//
// Таблица: Дата | Сумма | Описание | Детализация. Текст в ячейках выровнен по центру
// по вертикали, поэтому перенесённые строки «Детализации» лежат и над строкой с
// датой, и под ней. Строка таблицы определяется по ячейке с датой, остальные
// фрагменты привязываются к ближайшей по высоте дате. Колонка фрагмента — по
// ближайшему центру заголовка колонки (заголовки центрированы).

const DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
const AMOUNT_RE = /^([-\u2212\u2013+]?)\s*(\d[\d\s]*(?:[.,]\d+)?)\s*([A-Z]{3})$/;
const FX_RE = /^\(\s*(\d[\d\s]*(?:[.,]\d+)?)\s*([A-Z]{3})\s*\)$/;
const HEADER_WORDS = ['Дата', 'Сумма', 'Описание', 'Детализация'];
const LINE_TOLERANCE = 2.5;

const PERIOD_RE = /За период:\s*с\s*(\d{2}\.\d{2}\.\d{4})\s*по\s*(\d{2}\.\d{2}\.\d{4})/;
const ACCOUNT_RE = /Номер счета:\s*(KZ[0-9A-Z]{18})/;
const CURRENCY_RE = /Валюта счета:\s*([A-Z]{3})/;
const AVAILABLE_RE = /Доступно на\s*(\d{2}\.\d{2}\.\d{4}):\s*(-?\d[\d\s]*(?:[.,]\d+)?)\s*([A-Z]{3})/;

export function isoDate(text) {
  const m = DATE_RE.exec(String(text).trim());
  if (!m) return null;
  const [, d, mo, y] = m;
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (
    dt.getUTCFullYear() !== Number(y) ||
    dt.getUTCMonth() !== Number(mo) - 1 ||
    dt.getUTCDate() !== Number(d)
  ) return null;
  return `${y}-${mo}-${d}`;
}

// '1 234,5' -> '1234.50'
export function normalizeMoney(text) {
  const clean = String(text).replace(/\s+/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(clean)) return null;
  const [int, frac = ''] = clean.split('.');
  if (frac.length > 2) return null;
  return `${int}.${frac.padEnd(2, '0')}`;
}

// Некоторые PDF (в том числе выписки Forte) отдают текст по одному символу,
// а пробелы — отдельными элементами. Поэтому сначала склеиваем элементы одной
// строки в фрагменты: зазор больше RUN_GAP — это уже другая ячейка таблицы.
const RUN_GAP = 12;

function normalizeItems(page) {
  const raw = [];
  for (const it of (page && page.items) || []) {
    const str = typeof it.str === 'string' ? it.str : '';
    if (str === '') continue;
    const t = it.transform || [];
    const x = Number(t[4]);
    const y = Number(t[5]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    raw.push({ raw: str, x, y, w: Number(it.width) || 0 });
  }
  raw.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines = [];
  for (const it of raw) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= LINE_TOLERANCE) last.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }

  const out = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    let run = null;
    const flush = () => {
      if (run && run.firstX !== null) {
        const w = run.lastInk - run.firstX;
        out.push({
          raw: run.text,
          str: run.text.trim(),
          x: run.firstX,
          y: run.y,
          w,
          cx: run.firstX + w / 2,
        });
      }
      run = null;
    };
    for (const it of line.items) {
      const blank = it.raw.trim() === '';
      if (run && it.x - run.right > RUN_GAP) flush();
      if (!run) {
        if (blank) continue;
        run = { text: '', firstX: null, lastInk: 0, right: it.x, y: line.y };
      }
      const gap = it.x - run.right;
      if (gap > 1 && !/\s$/.test(run.text) && !/^\s/.test(it.raw)) run.text += ' ';
      run.text += it.raw;
      run.right = Math.max(run.right, it.x + it.w);
      if (!blank) {
        if (run.firstX === null) run.firstX = it.x;
        run.lastInk = Math.max(run.lastInk, it.x + it.w);
      }
    }
    flush();
  }
  return out;
}

function joinItems(items) {
  let text = '';
  let prev = null;
  for (const it of items) {
    if (prev) {
      const gap = it.x - (prev.x + prev.w);
      const hasSpace = /\s$/.test(prev.raw) || /^\s/.test(it.raw);
      if (!hasSpace && gap > 1) text += ' ';
    }
    text += it.raw;
    prev = it;
  }
  return text.replace(/\s+/g, ' ').trim();
}

// Фрагменты -> строки сверху вниз, внутри строки слева направо.
function toLines(items) {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= LINE_TOLERANCE) last.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.text = joinItems(line.items);
  }
  return lines;
}

// Текст всех страниц одной строкой (для detect и шапки).
export function statementText(pages) {
  return (pages || [])
    .map((page) => toLines(normalizeItems(page)).map((l) => l.text).join('\n'))
    .join('\n');
}

function findColumns(items) {
  for (const anchor of items.filter((i) => i.str === HEADER_WORDS[0])) {
    const cells = HEADER_WORDS.map((word) =>
      items.find((i) => i.str === word && Math.abs(i.y - anchor.y) <= LINE_TOLERANCE)
    );
    if (cells.every(Boolean)) return { y: anchor.y, centers: cells.map((c) => c.cx) };
  }
  return null;
}

function columnOf(item, centers) {
  let best = 0;
  let bestDist = Infinity;
  centers.forEach((c, i) => {
    const d = Math.abs(item.cx - c);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  return best;
}

// Перенос по ширине ячейки рвёт слова без дефиса («Kazakhsta» + «n JSC»).
// Склеиваем без пробела, если следующая строка начинается со строчной буквы
// или цифры; «M» + «CC:» — частный случай переноса внутри «MCC».
function joinWrapped(lines) {
  let text = '';
  for (const line of lines) {
    const next = line.text;
    if (!next) continue;
    if (!text) { text = next; continue; }
    const glue =
      !/[,;:]$/.test(text) &&
      (/^[a-zа-яё0-9]/.test(next) || (/(^|\s)M$/.test(text) && /^CC:/.test(next)));
    text += glue ? next : ` ${next}`;
  }
  return text;
}

function parsePage(page, pageNumber, prevCenters) {
  const items = normalizeItems(page);
  const found = findColumns(items);
  const centers = found ? found.centers : prevCenters;
  const result = { centers, rows: [], strayLines: 0 };

  if (!centers) {
    result.strayLines = items.filter((i) => DATE_RE.test(i.str)).length;
    return result;
  }

  const headerY = found ? found.y : Infinity;
  const footer = items.find((i) => /^Сформировано\s+в(\s|$)/.test(i.str));
  const footerY = footer ? footer.y : -Infinity;
  const body = items.filter(
    (i) => i.y < headerY - LINE_TOLERANCE && i.y > footerY + LINE_TOLERANCE
  );

  const anchors = body
    .filter((i) => columnOf(i, centers) === 0 && DATE_RE.test(i.str))
    .sort((a, b) => b.y - a.y);
  const anchorSet = new Set(anchors);

  const buckets = anchors.map((anchor) => ({ anchor, cols: [[], [], [], []] }));
  const stray = [];
  for (const it of body) {
    if (anchorSet.has(it)) continue;
    const col = columnOf(it, centers);
    if (col === 0 || buckets.length === 0) { stray.push(it); continue; }
    let bi = 0;
    let bd = Infinity;
    buckets.forEach((b, i) => {
      const d = Math.abs(b.anchor.y - it.y);
      if (d < bd) { bd = d; bi = i; }
    });
    buckets[bi].cols[col].push(it);
  }
  result.strayLines = toLines(stray).length;

  for (const b of buckets) {
    const problems = [];
    const date = isoDate(b.anchor.str);
    if (!date) problems.push('date');

    let amount = null;
    let fx = null;
    for (const line of toLines(b.cols[1])) {
      const am = AMOUNT_RE.exec(line.text);
      const fm = FX_RE.exec(line.text);
      if (am && !amount) {
        const value = normalizeMoney(am[2]);
        if (value) amount = { negative: /[-\u2212\u2013]/.test(am[1]), value, currency: am[3] };
        else problems.push('amount');
      } else if (fm && !fx) {
        const value = normalizeMoney(fm[1]);
        if (value) fx = `${value} ${fm[2]}`;
      } else {
        problems.push('amount-cell');
      }
    }
    if (!amount) problems.push('amount');

    const typeLabel = toLines(b.cols[2]).map((l) => l.text).join(' ').trim();
    if (!typeLabel) problems.push('type');

    result.rows.push({
      page: pageNumber,
      date,
      amount,
      fx,
      typeLabel,
      details: joinWrapped(toLines(b.cols[3])),
      problems,
    });
  }
  return result;
}

function parseHeader(text) {
  const account = ACCOUNT_RE.exec(text);
  if (!account) throw new Error('Не удалось прочитать номер счёта в шапке выписки Forte.');

  const period = PERIOD_RE.exec(text);
  const periodStart = period && isoDate(period[1]);
  const periodEnd = period && isoDate(period[2]);
  if (!periodStart || !periodEnd) {
    throw new Error('Не удалось прочитать период в шапке выписки Forte.');
  }

  const currency = CURRENCY_RE.exec(text);
  if (!currency) throw new Error('Не удалось прочитать валюту счёта в шапке выписки Forte.');

  let available = null;
  const av = AVAILABLE_RE.exec(text);
  if (av) {
    const negative = av[2].trim().startsWith('-');
    const value = normalizeMoney(av[2].replace('-', ''));
    const date = isoDate(av[1]);
    if (value && date) {
      available = { date, amount: negative ? `-${value}` : value, currency: av[3] };
    }
  }

  return {
    accountNumber: account[1],
    periodStart,
    periodEnd,
    currency: currency[1],
    available,
  };
}

// Возвращает шапку и сырые строки таблицы. Типы операций здесь не трактуются.
export function parseForteStatement(pages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('Выписка Forte пуста: не найдено ни одной страницы.');
  }
  const header = parseHeader(statementText(pages));

  const rows = [];
  let strayLines = 0;
  let centers = null;
  pages.forEach((page, index) => {
    const pageResult = parsePage(page, page.pageNumber || index + 1, centers);
    centers = pageResult.centers;
    rows.push(...pageResult.rows);
    strayLines += pageResult.strayLines;
  });
  return { header, rows, strayLines };
}
