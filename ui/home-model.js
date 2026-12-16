/**
 * QUEUE-19 (W60): данные «Главной» без DOM и сети.
 * Суммы — целые тиыны, валюты не складываются. Считаются только операции со статусом Confirmed; переводы — не доход
 * и не расход; привязанный возврат уменьшает расход в свой день, в категории исходной покупки.
 */
import { CASH_CURRENCY, isAnyOpening as isOpening } from '../js/cash-account.js';
import { accountViews, balanceTotals, finishedImports } from './accounts-model.js';
import { daysBetween } from './balance-days.js';
import { categoryLook, findItems, formatShort, monthTitle, monthsOf, parseDate, refundsOf } from './operations-model.js';

const MONTH_LIMIT = 12;
const TOP = 5;
const GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const DATIVE = ['январю', 'февралю', 'марту', 'апрелю', 'маю', 'июню', 'июлю', 'августу', 'сентябрю', 'октябрю', 'ноябрю', 'декабрю'];
const SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const cell = (value) => (value == null ? '' : String(value));
const indexOf = (month) => Number(month.slice(5, 7)) - 1;
export const NO_CATEGORY = 'none';

export const monthShort = (month) => SHORT[indexOf(month)];
/** «5 декабря, сб»; с годом — «5 декабря 2026, сб». */
export const dayName = (day, withYear = false) => `${Number(day.slice(8))} ${GENITIVE[indexOf(day)]}${withYear ? ` ${day.slice(0, 4)}` : ''}, ${WEEKDAYS[new Date(`${day}T00:00:00.000Z`).getUTCDay()]}`;
export const dayText = (day) => parseDate(day)?.text ?? '';
export const monthEnd = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
export const previousMonth = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), indexOf(month) - 1, 1)).toISOString().slice(0, 7);

const percentText = (value) => `${String(Math.abs(Math.round(value * 10) / 10)).replace('.', ',')}%`;
/** Доля: «12,5%». */
export const shareText = (part, whole) => (whole > 0 ? percentText((part / whole) * 100) : '');
/** На сколько изменилось: «+12,5%»; сравнивать не с чем — пустая строка. */
export const changeText = (now, before) => (before > 0 ? `${now >= before ? '+' : '−'}${percentText(((now - before) / before) * 100)}` : '');

const isCounted = (item) => item.signed !== null && item.values.Status === 'Confirmed';
const dayOf = (item) => cell(item.values.Date).trim();

/** Первый и последний день, о которых есть данные: операции и периоды выписок. */
export function dataRange(items, statements) {
  const days = items.filter((item) => item.dateKey && isCounted(item)).map(dayOf);
  for (const row of statements) for (const day of [cell(row.PeriodStart), cell(row.PeriodEnd)]) if (parseDate(day)) days.push(day);
  return days.reduce((range, day) => ({ from: !range.from || day < range.from ? day : range.from, to: day > range.to ? day : range.to }), { from: '', to: '' });
}

/** Дни выбранного периода, о которых могут быть данные. month '' — весь период. */
export function periodDays(month, range) {
  if (!range.to) return [];
  const from = month && `${month}-01` > range.from ? `${month}-01` : range.from;
  const to = month && monthEnd(month) < range.to ? monthEnd(month) : range.to;
  return daysBetween(from, to);
}

/** Итоги списка операций в одной валюте. refunds — refundsOf(все операции). */
export function periodTotals(list, refunds, currency) {
  const totals = { income: 0, expense: 0, result: 0, rate: null, byCategory: new Map(), incomeBy: new Map(), byDay: new Map() };
  const add = (map, key, minor) => map.set(key, (map.get(key) ?? 0) + minor);
  const spend = (item, category, minor) => {
    totals.expense += minor;
    add(totals.byCategory, category || NO_CATEGORY, minor);
    if (item.dateKey) add(totals.byDay, dayOf(item), minor);
  };
  for (const item of list) {
    if (!isCounted(item) || item.currency !== currency) continue;
    const minor = Math.abs(item.signed);
    if (item.type === 'Income') {
      totals.income += minor;
      add(totals.incomeBy, item.categoryId || NO_CATEGORY, minor);
    } else if (item.type === 'Expense') {
      spend(item, item.categoryId, minor);
    } else if (item.type === 'Refund') {
      const refund = refunds.get(item.id);
      if (refund?.appliedMinor > 0) spend(item, refund.original.categoryId, -refund.appliedMinor);
    }
  }
  totals.result = totals.income - totals.expense;
  totals.rate = totals.income > 0 ? (totals.result / totals.income) * 100 : null;
  return totals;
}

const nameOf = (categories, id) => (id === NO_CATEGORY ? { text: 'Без категории', tone: 'none' } : categoryLook(categories, id));
const byAmount = (map) => [...map].filter(([, minor]) => minor > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

/** Категории расходов по убыванию; категории, где вернули больше, чем потратили, — отдельно. */
export function categoryRows(totals, categories, before = null) {
  const rows = byAmount(totals.byCategory);
  const whole = rows.reduce((sum, [, minor]) => sum + minor, 0);
  return {
    whole,
    rows: rows.map(([id, minor]) => ({ id, minor, look: nameOf(categories, id), share: shareText(minor, whole), change: before ? changeText(minor, before.byCategory.get(id) ?? 0) : '' })),
    returned: [...totals.byCategory].filter(([, minor]) => minor < 0).map(([id, minor]) => ({ id, minor: -minor, look: nameOf(categories, id) })),
  };
}

/** Доли круга: цветные категории и «Без категории» — каждая своя, серые вместе. */
export function donutSlices({ rows, whole }) {
  const own = rows.filter((row) => row.look.tone !== 'other');
  const grey = rows.filter((row) => row.look.tone === 'other');
  const slices = own.map((row) => ({ id: row.id, minor: row.minor, label: row.look.text, tone: row.look.tone, share: row.share, note: '' }));
  if (grey.length === 1) slices.push({ id: grey[0].id, minor: grey[0].minor, label: grey[0].look.text, tone: 'other', share: grey[0].share, note: '' });
  if (grey.length > 1) {
    const minor = grey.reduce((sum, row) => sum + row.minor, 0);
    slices.push({ id: null, minor, label: 'Остальное', tone: 'other', share: shareText(minor, whole), note: grey.map((row) => row.look.text).join(', ') });
  }
  return slices;
}

/** Схема «откуда → куда». null — движений не было. */
export function flowOf(totals, categories) {
  const top = (map) => {
    const rows = byAmount(map);
    const rest = rows.slice(TOP).reduce((sum, [, minor]) => sum + minor, 0);
    const shown = rows.slice(0, TOP).map(([id, minor]) => { const look = nameOf(categories, id); return { id, minor, label: look.text, tone: look.tone }; });
    return rest ? [...shown, { id: 'rest', minor: rest, label: 'Остальное', tone: 'other' }] : shown;
  };
  const sum = (rows) => rows.reduce((total, row) => total + row.minor, 0);
  const income = top(totals.incomeBy);
  const expense = top(totals.byCategory);
  const came = sum(income);
  const spent = sum(expense);
  if (!came && !spent) return null;
  const nodes = [];
  const links = [];
  for (const row of income) {
    nodes.push({ id: `in:${row.id}`, label: row.label, column: 0, tone: 'other' });
    links.push({ from: `in:${row.id}`, to: 'all', minor: row.minor });
  }
  if (spent > came) {
    nodes.push({ id: 'before', label: 'Из остатка', column: 0, tone: 'bad' });
    links.push({ from: 'before', to: 'all', minor: spent - came });
  }
  nodes.push({ id: 'all', label: spent > came ? 'Всего' : 'Доходы', column: 1, tone: 'other' });
  if (came > spent) {
    nodes.push({ id: 'left', label: 'Осталось', column: 3, tone: 'accent' });
    links.push({ from: 'all', to: 'left', minor: came - spent });
  }
  if (spent) {
    nodes.push({ id: 'spent', label: 'Расходы', column: 2, tone: 'other' });
    links.push({ from: 'all', to: 'spent', minor: spent });
    for (const row of expense) {
      nodes.push({ id: `out:${row.id}`, label: row.label, column: 3, tone: row.tone });
      links.push({ from: 'spent', to: `out:${row.id}`, minor: row.minor });
    }
  }
  return { nodes, links, total: Math.max(came, spent) };
}

/** Месяцы, из которых можно выбрать период; новые сверху. */
export const homeMonths = (items) => monthsOf(items.filter((item) => isCounted(item) && !isOpening(item.values)));
export const isPartial = (month, range) => month !== '' && month === range.to.slice(0, 7) && range.to < monthEnd(month);
export const periodTitle = (month, range) => (month ? `${monthTitle(month)}${isPartial(month, range) ? ' · неполный' : ''}` : 'Весь период');

/**
 * @param {Object[]} items  операции (toItem) без операций отменённых импортов
 * @param {{ categories: Object[], imports: Object[], events: Object[], accounts: Object[] }} context
 * @param {{ month?: string, accounts?: Set<string> }} options  month '' — весь период; пустой accounts — все счета
 */
export function homeData(items, context, { month = '', accounts = new Set() } = {}) {
  const statements = finishedImports(context.imports, context.events);
  const range = dataRange(items, statements);
  const months = homeMonths(items);
  const scope = accounts.size ? items.filter((item) => accounts.has(item.accountKey)) : items;
  const views = accountViews(items, context).filter((view) => view.active && (!accounts.size || accounts.has(view.key)));
  const refunds = refundsOf(items);
  const inMonth = (list, key) => (key ? list.filter((item) => item.month === key) : list);

  // Тенге первыми: главные цифры экрана — в этой валюте, остальные отдельной строкой.
  const currencies = [...new Set([...views.map((view) => view.currency), ...scope.filter(isCounted).map((item) => item.currency)])]
    .sort((a, b) => Number(b === CASH_CURRENCY) - Number(a === CASH_CURRENCY) || (a < b ? -1 : 1));
  const currency = currencies[0] ?? CASH_CURRENCY;
  const own = inMonth(scope, month);
  const totals = periodTotals(own, refunds, currency);

  // Неполный месяц сравнивается с теми же числами прошлого. Прошлый месяц должен быть загружен с начала.
  let previous = null;
  const before = month && previousMonth(month);
  if (before && range.from <= `${before}-01`) {
    const partial = isPartial(month, range);
    const last = Number(range.to.slice(8));
    const list = inMonth(scope, before).filter((item) => !partial || Number(item.dateKey.slice(6)) <= last);
    const label = partial ? `к ${last === 1 ? '1' : `1–${last}`} ${GENITIVE[indexOf(before)]}` : `к ${DATIVE[indexOf(before)]}`;
    previous = { ...periodTotals(list, refunds, currency), label };
  }

  const ownViews = views.filter((view) => view.currency === currency);
  const balances = balanceTotals(views);
  const oldest = ownViews.filter((view) => view.inTotal !== false && view.balance.minor !== null && view.lastImport).map((view) => cell(view.lastImport.PeriodEnd)).sort()[0] ?? '';
  const days = periodDays(month, range);
  const shown = own.filter((item) => !item.archived && !isOpening(item.values));
  return {
    month, range, months, views, currency, totals, previous,
    hasData: months.length > 0 || views.length > 0,
    balance: { minor: balances.totals.get(currency) ?? null, unknown: ownViews.filter((view) => view.inTotal !== false && view.balance.minor === null).length, oldest, debt: balances.debt.get(currency) ?? null },
    // Остаток по дням — только счета, которые входят в общий остаток.
    balanceViews: views.filter((view) => view.inTotal !== false),
    others: currencies.slice(1).map((code) => {
      const { income, expense } = periodTotals(own, refunds, code);
      return { currency: code, income, expense, balance: balances.totals.get(code) ?? null };
    }),
    spending: days.map((day) => ({ day, minor: totals.byDay.get(day) ?? 0 })),
    byMonth: months.slice(0, MONTH_LIMIT).reverse().map((key) => {
      const { income, expense } = periodTotals(inMonth(scope, key), refunds, currency);
      return { month: key, income, expense };
    }),
    recent: findItems(shown).slice(0, TOP),
    biggest: shown.filter((item) => item.type === 'Expense' && item.currency === currency && isCounted(item)).sort((a, b) => a.signed - b.signed).slice(0, TOP),
    /** Из чего сложился расход дня. */
    spendingOn: (day) => own.filter((item) => dayOf(item) === day && isCounted(item) && item.currency === currency
      && (item.type === 'Expense' || (item.type === 'Refund' && refunds.get(item.id)?.appliedMinor > 0))),
  };
}

export const otherText = ({ currency, income, expense, balance }) => `Отдельно в ${currency}: ${[
  balance === null ? '' : `остаток ${formatShort(balance, currency)}`, `доходы ${formatShort(income, currency)}`, `расходы ${formatShort(expense, currency)}`,
].filter(Boolean).join(', ')}. Валюты не складываются.`;
