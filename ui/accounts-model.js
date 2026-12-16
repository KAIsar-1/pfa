/**
 * QUEUE-18 (W53–W55): счета для экрана «Счета». Без DOM и сети.
 * Счёт появляется сам из операций и завершённых импортов; лист Accounts хранит только название и видимость.
 * Остаток банковского счёта — из выписки с самой поздней датой конца периода, наличных — по записанным операциям.
 * Неизвестный остаток так и остаётся неизвестным: ноль вместо него не подставляется.
 */
import { cancelReason } from '../js/import-cancel.js';
import { CASH_BANK, CASH_CURRENCY, CASH_KEY, cashBalance } from '../js/cash-account.js';
import { depositBalance, isDepositId } from '../js/deposit-account.js';
import { DASH, accountLabels, accountOfRow, fold, hiddenAccounts, parseDate, totalsOf } from './operations-model.js';

const cell = (value) => (value == null ? '' : String(value));
const FINISHED = new Set(['Completed', 'CompletedWithWarnings']);

/** Завершённые импорты; отменённые и те, чья отмена не доведена до конца, не считаются. Поздний период сверху. */
export function finishedImports(imports, events) {
  const reasons = new Set(events.map((event) => cell(event.Reason)));
  const byText = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
  return imports.map((row, index) => ({ row, index }))
    .filter(({ row }) => FINISHED.has(row.ImportStatus) && !reasons.has(cancelReason(cell(row.ImportID))))
    .sort((a, b) => byText(cell(a.row.PeriodEnd), cell(b.row.PeriodEnd)) || byText(cell(a.row.CreatedAt || a.row.ImportDate), cell(b.row.CreatedAt || b.row.ImportDate)) || b.index - a.index)
    .map(({ row }) => row);
}

/** Остаток по выписке. При одинаковом конце периода берётся загруженная позже, в которой остаток есть. */
/** Accounts.InTotal: true, false или null — не задан. */
const totalCell = (row) => {
  const value = row?.InTotal;
  return value === true || value === 'TRUE' || value === 'true' ? true : value === false || value === 'FALSE' || value === 'false' ? false : null;
};
/** Входит ли счёт в общий остаток (решение владельца 16.12.2026): кредитка — нет, остальные — да, если не выбрано иначе. */
const inTotalOf = (row, isCredit) => totalCell(row) ?? !isCredit;

function statementBalance(own) {
  const [latest] = own;
  if (!latest) return { minor: null, date: '' };
  const same = own.filter((row) => cell(row.PeriodEnd) === cell(latest.PeriodEnd));
  const row = same.find((entry) => Number.isSafeInteger(entry.StatementBalance)) ?? latest;
  return { minor: Number.isSafeInteger(row.StatementBalance) ? row.StatementBalance : null, date: parseDate(cell(row.PeriodEnd))?.text ?? '' };
}

/**
 * @param {Object[]} items    операции (toItem), без операций отменённых импортов
 * @param {{ imports: Object[], events: Object[], accounts: Object[] }} context
 * @param {{ month?: string }} [options]  '' — весь период
 * @returns {Object[]} видимые счета по названию, «Наличные» последними из видимых, скрытые — в конце
 */
export function accountViews(items, { imports = [], events = [], accounts = [] } = {}, { month = '' } = {}) {
  const finished = finishedImports(imports, events);
  const byKey = new Map();
  const add = (source, currency) => {
    const view = byKey.get(source.accountKey) ?? { key: source.accountKey, bank: source.bank, accountId: source.account, currencies: new Map(), items: [] };
    if (currency) view.currencies.set(currency, (view.currencies.get(currency) ?? 0) + 1);
    byKey.set(source.accountKey, view);
    return view;
  };
  for (const item of items) if (item.accountKey !== `${DASH}|${DASH}`) add(item, item.currency).items.push(item);
  for (const row of finished) if (cell(row.Bank) && cell(row.AccountID)) add(accountOfRow(row));
  const rows = new Map();
  for (const row of accounts) {
    const source = accountOfRow(row);
    if (source.bank === DASH || source.account === DASH) continue;
    add(source);
    rows.set(source.accountKey, row);
  }
  const hidden = hiddenAccounts(accounts);
  const labels = accountLabels([...byKey.values()].map((view) => ({ bank: view.bank, account: view.accountId, accountKey: view.key })), accounts, { reveal: true, imports: finished });
  const values = items.map((item) => item.values);
  const cash = cashBalance(values);
  const views = [...byKey.values()].map((view) => {
    const row = rows.get(view.key) ?? null;
    const own = finished.filter((entry) => accountOfRow(entry).accountKey === view.key);
    // Депозит без выписок ведётся вручную, как «Наличные» (16.12.2026).
    const deposit = isDepositId(view.accountId) && !own.length ? depositBalance(values, view.bank, view.accountId) : null;
    const isDeposit = deposit !== null;
    const manual = isDeposit ? deposit : view.key === CASH_KEY ? cash : null;
    const isCash = view.key === CASH_KEY;
    const currency = isCash || isDeposit ? CASH_CURRENCY : [...view.currencies].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (cell(row?.Currency).trim().toUpperCase() || CASH_CURRENCY);
    const total = totalsOf(view.items.filter((item) => !month || item.month === month), view.items).get(currency) ?? { income: 0, expense: 0 };
    // Кредитка (16.12.2026): в выписке доступная сумма. Остаток счёта = доступная − кредитный лимит
    // из карточки счёта (долг со знаком минус); без лимита остаток не известен.
    const isCredit = !manual && /-credit\//.test(cell(own[0]?.ParserVersion));
    const limitCell = cell(row?.CreditLimit).trim();
    const creditLimit = limitCell !== '' && Number.isSafeInteger(Number(limitCell)) ? Number(limitCell) : null;
    const statement = manual ? null : statementBalance(own);
    const available = isCredit ? statement.minor : null;
    const balance = manual ? { minor: manual.exists ? manual.minor : null, date: '' }
      : isCredit ? { minor: available !== null && creditLimit !== null ? available - creditLimit : null, date: statement.date }
        : statement;
    return {
      key: view.key, bank: view.bank, accountId: view.accountId, currency, isCash, isDeposit, active: !hidden.has(view.key), label: labels.get(view.key),
      name: cell(row?.AccountName).trim(), savedName: cell(row?.AccountName), tail: manual ? '' : tailOf(view.accountId),
      balance, isCredit, available, creditLimit, inTotal: inTotalOf(row, isCredit), inTotalSaved: totalCell(row),
      opening: manual ? manual.opening : null, lastImport: own[0] ?? null, income: total.income, expense: total.expense,
    };
  });
  // Решение владельца (15.12.2026): где больше денег, тот выше. Скрытые — в конце; тенге раньше других валют
  // (их не сравнить без курса); счёт без известного остатка — после счетов с остатком.
  const rank = (view) => [view.active ? 0 : 1, view.currency === CASH_CURRENCY ? '' : view.currency, view.balance.minor === null ? 1 : 0];
  return views.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return (b.balance.minor ?? 0) - (a.balance.minor ?? 0) || a.label.localeCompare(b.label, 'ru');
  });
}

export function tailOf(account) {
  const tail = account.replace(/[^\p{L}\p{N}]/gu, '').replace(/(\d)[A-Z]{3}$/, '$1'); // Freedom: номер счёта кончается кодом валюты (…1234KZT)
  return account === DASH ? '' : tail.length > 4 ? tail.slice(-4) : account;
}

/** Итог по видимым счетам, у каждой валюты свой. unknown — сколько счетов без известного остатка. */
export function balanceTotals(views) {
  const totals = new Map();
  let unknown = 0;
  // Счета вне общего остатка (кредитки по умолчанию): отдельно — долг по кредиткам и прочие.
  const debt = new Map();
  const outside = new Map();
  for (const view of views) {
    if (!view.active) continue;
    if (view.inTotal === false) {
      if (view.balance.minor === null) continue;
      const into = view.isCredit ? debt : outside;
      into.set(view.currency, (into.get(view.currency) ?? 0) + view.balance.minor);
      continue;
    }
    if (view.balance.minor === null) { unknown += 1; continue; }
    totals.set(view.currency, (totals.get(view.currency) ?? 0) + view.balance.minor);
  }
  // Тенге первыми, остальные валюты по алфавиту.
  const rank = ([currency]) => (currency === CASH_CURRENCY ? '' : currency);
  const sorted = (map) => new Map([...map].sort((a, b) => (rank(a) < rank(b) ? -1 : 1)));
  return { totals: sorted(totals), unknown, debt: sorted(debt), outside: sorted(outside) };
}

/** Занято ли название другим счётом. «Наличные» — всегда имя счёта наличных. */
export const isNameTaken = (views, view, name) => views.some((other) => other.key !== view.key && [other.name, other.label].some((text) => fold(text) === fold(name)))
  || (!view.isCash && fold(name) === fold(CASH_BANK));
