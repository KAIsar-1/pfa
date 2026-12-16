/**
 * QUEUE-19 (W59): остаток на конец каждого дня. Без DOM и сети, таблица не меняется.
 *
 * Банковский счёт: известен остаток на конец выписки (ImportLog.StatementBalance), дальше — назад по операциям,
 * пока дни покрыты выписками. Наличные: от остатка на начало вперёд. Неизвестный день так и остаётся null.
 * Все даты здесь — строки YYYY-MM-DD, суммы — целые тиыны.
 */
import { isUserExcluded } from '../js/change-history.js';
import { CASH_CURRENCY, isManualAccountRow, isOpening } from '../js/cash-account.js';
import { accountOfRow, parseDate } from './operations-model.js';

const DAY = 86_400_000;
const cell = (value) => (value == null ? '' : String(value));
const isDay = (value) => parseDate(value) !== null;
export const shiftDay = (day, step) => new Date(Date.parse(`${day}T00:00:00.000Z`) + step * DAY).toISOString().slice(0, 10);
/** Все дни от from до to включительно. */
export function daysBetween(from, to) {
  const days = [];
  for (let day = from; day <= to; day = shiftDay(day, 1)) days.push(day);
  return days;
}

/**
 * Операции, которые меняли деньги на счёте. Исключённая пользователем операция из выписки в расходы не идёт,
 * но деньги на карте она двигала; второй экземпляр дубликата — нет.
 */
export function movesOf(view, items, events = []) {
  return items.filter((item) => {
    if (item.accountKey !== view.key || item.signed === null || item.currency !== view.currency || !item.dateKey) return false;
    if (item.values.Status === 'Confirmed') return true;
    return !view.isCash && !view.isDeposit && isUserExcluded(item.values, events);
  });
}

const dayOf = (item) => cell(item.values.Date).trim();
function sumByDay(moves) {
  const sums = new Map();
  for (const item of moves) sums.set(dayOf(item), (sums.get(dayOf(item)) ?? 0) + item.signed);
  return sums;
}

/** Остатки из выписок счёта по дате конца периода. При одинаковой дате — загруженная позже, в которой остаток есть. */
function anchorsOf(own) {
  const anchors = new Map(); // own упорядочен: поздние периоды и поздние загрузки первыми
  for (const row of own) {
    const day = cell(row.PeriodEnd);
    if (isDay(day) && Number.isSafeInteger(row.StatementBalance) && !anchors.has(day)) anchors.set(day, row);
  }
  return anchors;
}

/**
 * @param {Object} view      счёт из accountViews
 * @param {Object[]} items   операции (toItem) без операций отменённых импортов
 * @param {{ statements: Object[], events: Object[] }} source  statements — завершённые импорты, поздние первыми
 * @returns {{ days: Map<string, number>, from: string, to: string, mismatches: { day: string, minor: number }[], gaps: { from: string, to: string }[], doubtful: boolean }}
 *   days — известные дни; mismatches — конец более ранней выписки не сошёлся с операциями после него.
 */
export function accountBalanceDays(view, items, { statements = [], events = [] } = {}) {
  const moves = movesOf(view, items, events);
  const result = { days: new Map(), from: '', to: '', mismatches: [], gaps: [], doubtful: false };
  return view.isCash || view.isDeposit ? cashDays(view, moves, result) : bankDays(view, moves, statements, result);
}

function cashDays(view, moves, result) {
  const since = cell(view.opening?.Date).trim();
  if (!view.opening || !isDay(since)) return result;
  const own = moves.filter((item) => isManualAccountRow(item.values) && item.currency === CASH_CURRENCY && dayOf(item) >= since);
  const sums = sumByDay(own);
  result.from = since;
  result.to = own.reduce((max, item) => (dayOf(item) > max ? dayOf(item) : max), since);
  let minor = 0;
  for (const day of daysBetween(result.from, result.to)) result.days.set(day, minor += sums.get(day) ?? 0);
  return result;
}

function bankDays(view, moves, statements, result) {
  const own = statements.filter((row) => accountOfRow(row).accountKey === view.key && isDay(cell(row.PeriodEnd)));
  const anchors = anchorsOf(own);
  const ends = [...anchors.keys()].sort().reverse();
  if (!ends.length) return result;
  const periods = own.filter((row) => isDay(cell(row.PeriodStart)) && cell(row.PeriodStart) <= cell(row.PeriodEnd)).map((row) => [cell(row.PeriodStart), cell(row.PeriodEnd)]);
  const isCovered = (day) => periods.some(([from, to]) => from <= day && day <= to);
  const sums = sumByDay(moves);
  // Выписку могли сделать среди дня: остальные операции этого дня пришли со следующей, и такая разница — не ошибка.
  const laterOn = (day) => {
    const known = new Set(own.filter((row) => cell(row.PeriodEnd) <= day).map((row) => cell(row.ImportID)));
    return moves.filter((item) => dayOf(item) === day && !known.has(cell(item.values.ImportID))).reduce((sum, item) => sum + item.signed, 0);
  };

  [result.to] = ends;
  let day = result.to;
  let minor = anchors.get(day).StatementBalance;
  for (;;) {
    if (day !== result.to && anchors.has(day)) {
      const stated = anchors.get(day).StatementBalance;
      if (minor !== stated && minor !== stated + laterOn(day)) {
        result.mismatches.push({ day, minor: minor - stated });
        minor = stated;
      }
    }
    result.days.set(day, minor);
    minor = isCovered(day) ? minor - (sums.get(day) ?? 0) : null; // у выписки нет начала периода: раньше её конца ничего не известно
    day = shiftDay(day, -1);
    if (minor !== null && (isCovered(day) || anchors.has(day))) continue;
    const earlier = ends.find((end) => end <= day);
    if (!earlier) break;
    // Перерыв между выписками. Остаток до и после одинаковый — значит, деньги не двигались.
    const stated = anchors.get(earlier).StatementBalance;
    const between = daysBetween(shiftDay(earlier, 1), day);
    if (minor === stated && between.every((key) => !sums.has(key))) for (const key of between) result.days.set(key, minor);
    else if (between.length) result.gaps.push({ from: between[0], to: day });
    day = earlier;
    minor = stated;
  }
  result.from = [...result.days.keys()].reduce((min, key) => (key < min ? key : min), result.to);
  const doubtful = (row) => (Number.isSafeInteger(row.BalanceMismatch) && row.BalanceMismatch !== 0) || (Number.isSafeInteger(row.UnrecognizedRowCount) && row.UnrecognizedRowCount > 0);
  result.doubtful = own.some(doubtful);
  return result;
}

/** Остаток счёта на конец дня. После последних данных держится последний известный остаток. */
export const balanceAt = (series, day) => (series.to && day > series.to ? series.days.get(series.to) : series.days.get(day)) ?? null;

/**
 * Сумма по счетам одной валюты. День известен, только если известны остатки всех счетов:
 * иначе линия прыгала бы в день, когда появился ещё один счёт.
 * @returns {{ day: string, minor: number|null }[]}
 */
export function totalBalanceDays(list, days) {
  return days.map((day) => {
    let minor = list.length ? 0 : null;
    for (const series of list) {
      const own = balanceAt(series, day);
      if (own === null) { minor = null; break; }
      minor += own;
    }
    return { day, minor };
  });
}
