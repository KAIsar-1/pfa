/**
 * Данные раздела «Операции» без DOM: разбор строк листа Transactions, поиск, фильтры, сортировка и итоги.
 * Суммы — целые тиыны, валюты никогда не складываются между собой.
 */
import { resolveRefunds } from '../js/calculations.js';
import { REVIEWED } from '../js/change-history.js';
import { TYPES_BY_DIRECTION } from '../js/transaction-edit.js';
import { CASH_BANK, CASH_KEY, OPENING_TYPE } from '../js/cash-account.js';

export const DASH = '—';
const NBSP = '\u00A0';
const MINUS = '\u2212';
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];

/** Русские названия типов операций. Неизвестный тип показывается как есть. */
export const TYPE_LABELS = Object.freeze({
  Expense: 'Расход',
  Income: 'Доход',
  Transfer: 'Перевод',
  Refund: 'Возврат',
  CashWithdrawal: 'Наличные',
  Investment: 'Инвестиция',
  [OPENING_TYPE]: 'Остаток на начало',
});

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const cell = (value) => (value == null ? '' : String(value));
/** Для сравнения без учёта регистра, «ё» и лишних пробелов. */
export const fold = (value) => cell(value).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();

/** Строго YYYY-MM-DD с проверкой реального календарного дня. */
export function parseDate(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12) return null;
  const limit = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  if (day < 1 || day > limit) return null;
  return { key: `${match[1]}${match[2]}${match[3]}`, text: `${match[3]}.${match[2]}.${match[1]}` };
}

/** Время нужно только для порядка внутри одного дня; на экран не выводится. */
function parseTimeKey(value) {
  if (typeof value !== 'string') return '';
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}:${match[3] ?? '00'}` : '';
}

function textOrDash(value) {
  if (typeof value !== 'string') return DASH;
  const trimmed = value.trim();
  return trimmed === '' ? DASH : trimmed;
}

/** Тип по-русски; значения вне словаря (и служебные имена вроде constructor) — как есть. */
export const typeLabel = (text) => (Object.hasOwn(TYPE_LABELS, text) ? TYPE_LABELS[text] : text);

const digits = (minor) => `${String(Math.floor(minor / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP)},${String(minor % 100).padStart(2, '0')}`;
/** Сумма со знаком: «−1 250,50 ₸». */
export const formatSigned = (minor, currency) => `${minor < 0 ? MINUS : minor > 0 ? '+' : ''}${digits(Math.abs(minor))}${NBSP}${currency === 'KZT' ? '₸' : currency}`;

/** Знак и валюту не угадываем: без корректных Amount, Direction и Currency суммы нет. */
function readAmount({ Amount: amount, Direction: direction, Currency: currency }) {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return null;
  const dir = typeof direction === 'string' ? direction.trim().toLowerCase() : '';
  if (dir !== 'debit' && dir !== 'credit') return null;
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(code)) return null;
  return { signed: dir === 'debit' && amount > 0 ? -amount : amount, currency: code, kind: amount === 0 ? 'zero' : dir };
}

/** Сумма без знака «+»: остатки. */
export const formatPlain = (minor, currency) => formatSigned(minor, currency).replace('+', '');

/** Без «,00»: карточки и графики «Главной». */
export const formatShort = (minor, currency) => formatPlain(minor, currency).replace(`,00${NBSP}`, NBSP);

/** Банк, счёт и их общий ключ у любой строки таблицы: Transactions, ImportLog, Accounts. */
export function accountOfRow(values) {
  const bank = textOrDash(values.Bank);
  // номер счёта из одних цифр таблица может вернуть числом
  const account = Number.isSafeInteger(values.AccountID) ? String(values.AccountID) : textOrDash(values.AccountID);
  return { bank, account, accountKey: `${bank}|${account}` };
}

/** Amount — целое число минимальных единиц (тиын). */
export function formatAmount(values) {
  const read = readAmount(values);
  return read ? { text: formatSigned(read.signed, read.currency), kind: read.kind } : null;
}

/** Строка листа -> операция для экрана. */
export function toItem(entry) {
  const values = entry && typeof entry === 'object' && entry.values
    && typeof entry.values === 'object' && !Array.isArray(entry.values)
    ? entry.values
    : {};
  const date = parseDate(values.Date);
  const read = readAmount(values);
  const type = textOrDash(values.Type);
  return {
    values,
    id: cell(values.TransactionID),
    rowNumber: entry && Number.isSafeInteger(entry.rowNumber) ? entry.rowNumber : 0,
    dateKey: date ? date.key : '',
    timeKey: parseTimeKey(values.Time),
    dateText: date ? date.text : DASH,
    month: date ? `${date.key.slice(0, 4)}-${date.key.slice(4, 6)}` : '',
    ...accountOfRow(values),
    description: textOrDash(values.Description),
    comment: cell(values.Comment).trim(),
    categoryId: cell(values.CategoryID),
    type,
    archived: values.Status === 'Archived',
    signed: read ? read.signed : null,
    currency: read ? read.currency : '',
    amount: read ? { text: formatSigned(read.signed, read.currency), kind: read.kind } : null,
  };
}

/** Категория есть только у расходов и доходов. */
export const hasCategory = (item) => item.type === 'Expense' || item.type === 'Income';
/** Типы, между которыми пользователь может выбрать; пусто — тип этой операции не меняется. */
export function typeOptions(item) {
  const types = TYPES_BY_DIRECTION[item.values.Direction] ?? [];
  return types.includes(item.type) ? types : [];
}
export const isLinked = (item) => cell(item.values.TransferID).trim() !== '';

/**
 * Поля, которые меняются вместе с типом: категория есть только у расходов и доходов, покупка — только у возврата.
 * «Перевод», выбранный пользователем, — уже ответ, поэтому он сразу отмечен как проверенный.
 */
export function typeChanges(item, type) {
  const changes = {};
  const put = (field, value) => { if (cell(item.values[field]) !== value) changes[field] = value; };
  put('Type', type);
  if (type !== 'Expense' && type !== 'Income') put('CategoryID', '');
  if (type !== 'Refund') put('RelatedTransactionID', '');
  if (type === 'Transfer') put('RelationshipStatus', REVIEWED);
  else if (cell(item.values.RelationshipStatus) === REVIEWED) put('RelationshipStatus', '');
  return changes;
}

/** Без ключа или времени изменения строку нельзя безопасно записать. */
export const isEditable = (item) => item.id !== '' && typeof item.values.UpdatedAt === 'string' && item.values.UpdatedAt !== '';

/** Ключи счетов, которые пользователь скрыл (лист Accounts). Пустая ячейка IsActive — счёт виден. */
export const hiddenAccounts = (accounts = []) => new Set(accounts.filter((row) => row.IsActive === false).map((row) => accountOfRow(row).accountKey));
export const HIDDEN_LABEL = 'Скрытый счёт';

/** Заменить изменённые операции и добавить новые: после записи таблица не перечитывается. */
export function mergeRows(items, transactions) {
  const fresh = new Map(transactions.map((values) => [cell(values.TransactionID), values]));
  const next = items.map((item) => {
    const values = fresh.get(item.id);
    fresh.delete(item.id);
    return values ? toItem({ rowNumber: item.rowNumber, values }) : item;
  });
  let rowNumber = items.reduce((max, item) => Math.max(max, item.rowNumber), 1);
  for (const values of fresh.values()) next.push(toItem({ rowNumber: rowNumber += 1, values }));
  return next;
}

/**
 * Подпись счёта: своё название, иначе «Kaspi ·· 4417». Если у двух счетов она совпала — номер целиком.
 * Скрытый счёт нигде, кроме экрана «Счета» (reveal), не называется.
 */
export function accountLabels(items, accounts = [], { reveal = false, imports = [] } = {}) {
  const names = new Map(accounts.map((row) => [accountOfRow(row).accountKey, cell(row.AccountName).trim()]));
  const hidden = reveal ? new Set() : hiddenAccounts(accounts);
  const cards = cardEndings(imports);
  // Счета одной карты в разных валютах (Freedom): у не-тенговых к окончанию карты добавляется валюта.
  const cardUse = new Map();
  for (const key of new Set(items.map((item) => item.accountKey))) if (cards.has(key)) cardUse.set(cards.get(key), (cardUse.get(cards.get(key)) ?? 0) + 1);
  const short = (item) => {
    const card = cards.get(item.accountKey);
    if (card) {
      const currency = item.account.match(/\d([A-Z]{3})$/)?.[1];
      return `${item.bank} *${card}${cardUse.get(card) > 1 && currency && currency !== 'KZT' ? ` ${currency}` : ''}`;
    }
    const tail = item.account.replace(/[^\p{L}\p{N}]/gu, '').replace(/(\d)[A-Z]{3}$/, '$1'); // Freedom: номер счёта кончается кодом валюты (…1234KZT)
    return item.account === DASH ? item.bank : `${item.bank} ·· ${tail.length > 4 ? tail.slice(-4) : item.account}`;
  };
  const label = (item) => {
    if (hidden.has(item.accountKey)) return { short: HIDDEN_LABEL, full: HIDDEN_LABEL };
    const name = names.get(item.accountKey) || (item.accountKey === CASH_KEY ? CASH_BANK : /^deposit-[0-9a-f]{8}$/.test(item.account) ? `Депозит ${item.bank}` : '');
    const full = item.account === DASH ? item.bank : `${item.bank}, ${item.account}`;
    return name ? { short: name, full: `${name} (${full})` } : { short: short(item), full };
  };
  const labels = new Map(items.map((item) => [item.accountKey, label(item)]));
  const seen = new Map();
  for (const { short: text } of labels.values()) seen.set(text, (seen.get(text) ?? 0) + 1);
  return new Map([...labels].map(([key, text]) => [key, seen.get(text.short) > 1 ? text.full : text.short]).sort((a, b) => a[1].localeCompare(b[1], 'ru')));
}

/**
 * Окончание номера карты по счёту: из ParserVersion последнего неотменённого импорта («…;card=4110»).
 * Номер карты печатается в шапке выписки; в таблицу пишутся только последние 4 цифры.
 */
export function cardEndings(imports = []) {
  const latest = new Map();
  for (const row of imports) {
    if (cell(row.ImportStatus) === 'Cancelled') continue;
    const card = cell(row.ParserVersion).match(/(?:^|;)card=(\d{4})(?:;|$)/)?.[1];
    if (!card) continue;
    const key = accountOfRow(row).accountKey;
    const date = cell(row.ImportDate) || cell(row.CreatedAt);
    if (!latest.has(key) || latest.get(key).date < date) latest.set(key, { card, date });
  }
  return new Map([...latest].map(([key, value]) => [key, value.card]));
}

/** Месяцы, за которые есть операции; новые сверху. */
export const monthsOf = (items) => [...new Set(items.map((item) => item.month).filter(Boolean))].sort().reverse();
export const monthTitle = (month) => `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;

/**
 * Что показать в столбце «Категория». categories = null — категории не загружены, тогда показывается тип.
 * @returns {{ text: string, tone: string }} tone: '' | 'none' | 'missing' | 'c1'…'c5' | 'income' | 'other'
 */
export function categoryView(item, categories) {
  if (!categories || !hasCategory(item)) return { text: typeLabel(item.type), tone: item.type === DASH ? 'missing' : '' };
  if (!item.categoryId) return { text: 'Без категории', tone: 'none' };
  return categoryLook(categories, item.categoryId);
}

/** Цвет зависит от места категории в листе: первые пять расходных — цветные, остальные серые. */
export function categoryLook(categories, id) {
  const category = categories.find((row) => cell(row.CategoryID) === id);
  if (!category) return { text: 'Категории нет в таблице', tone: 'other' };
  if (category.Type === 'Income') return { text: cell(category.Name), tone: 'income' };
  const place = categories.filter((row) => row.Type === 'Expense').indexOf(category);
  return { text: cell(category.Name), tone: place >= 0 && place < 5 ? `c${place + 1}` : 'other' };
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Сначала новые: дата, время, номер строки. Без даты — в конец. */
const newestFirst = (a, b) => compareText(b.dateKey, a.dateKey) || compareText(b.timeKey, a.timeKey) || b.rowNumber - a.rowNumber;

export const DEFAULT_FILTERS = Object.freeze({ query: '', month: '', type: '', category: '', archived: false });
export const DEFAULT_SORT = Object.freeze({ key: 'date', dir: -1 });

function matchesQuery(item, text, number) {
  if (!text) return true;
  if (fold(`${item.description} ${item.comment}`).includes(text)) return true;
  return number !== '' && item.signed !== null && digits(Math.abs(item.signed)).replaceAll(NBSP, '').includes(number);
}

/** Найти и упорядочить. accounts — Set ключей счетов, пустой = все. */
export function findItems(items, { filters = DEFAULT_FILTERS, accounts = new Set(), sort = DEFAULT_SORT, categories = null, labels = new Map() } = {}) {
  const text = fold(filters.query);
  const compact = text.replace(/\s/g, '').replace('.', ',');
  const number = /^\d+(,\d{0,2})?$/.test(compact) ? compact : '';
  const list = items.filter((item) => (filters.archived || !item.archived)
    && (!filters.month || item.month === filters.month)
    && (!accounts.size || accounts.has(item.accountKey))
    && (!filters.type || item.type === filters.type)
    && (!filters.category || (filters.category === 'none' ? hasCategory(item) && !item.categoryId : item.categoryId === filters.category))
    && matchesQuery(item, text, number));
  const keys = {
    date: (item) => item.dateKey,
    description: (item) => item.description,
    category: (item) => categoryView(item, categories).text,
    account: (item) => labels.get(item.accountKey) ?? item.accountKey,
    amount: (item) => item.signed,
  };
  const keyOf = keys[sort.key] ?? keys.date;
  const isMissing = (value) => value === null || value === '' || value === DASH;
  return list.sort((a, b) => {
    const x = keyOf(a);
    const y = keyOf(b);
    if (isMissing(x) !== isMissing(y)) return isMissing(x) ? 1 : -1; // пустые значения всегда в конце
    if (sort.key === 'date' && sort.dir < 0) return newestFirst(a, b);
    const order = typeof x === 'number' && typeof y === 'number' ? x - y : sort.key === 'date' ? compareText(x, y) || compareText(a.timeKey, b.timeKey) : String(x).localeCompare(String(y), 'ru');
    return order * sort.dir || newestFirst(a, b);
  });
}

const toTx = (item) => ({
  transactionId: item.id, date: cell(item.values.Date), amountMinor: item.signed === null ? 0 : Math.abs(item.signed), currency: item.currency,
  direction: item.values.Direction, type: item.type, categoryId: item.categoryId, relatedTransactionId: cell(item.values.RelatedTransactionID) || null, status: item.values.Status,
});

/** Решение по каждому возврату (js/calculations.js); покупка ищется среди всех операций, а не только показанных. */
export const refundsOf = (items) => resolveRefunds(items.filter((item) => item.signed !== null).map(toTx));

/**
 * Доходы и расходы найденных операций по валютам; переводы и исключённые не считаются.
 * Возврат уменьшает расход, даже если сама покупка в список не попала (all — все операции).
 */
export function totalsOf(list, all) {
  const refunds = list.some((item) => item.type === 'Refund') ? refundsOf(all) : new Map();
  const totals = new Map();
  for (const item of list) {
    if (item.signed === null || item.values.Status !== 'Confirmed') continue;
    const total = totals.get(item.currency) ?? { income: 0, expense: 0 };
    if (item.type === 'Income') total.income += Math.abs(item.signed);
    else if (item.type === 'Expense') total.expense += Math.abs(item.signed);
    else if (item.type === 'Refund') total.expense -= refunds.get(item.id)?.appliedMinor ?? 0;
    totals.set(item.currency, total);
  }
  return totals;
}

/** Сумма со знаком по каждой валюте: «−12 000,00 ₸, −5,00 USD». */
export function sumText(list) {
  const sums = new Map();
  for (const item of list) if (item.signed !== null) sums.set(item.currency, (sums.get(item.currency) ?? 0) + item.signed);
  return [...sums].map(([currency, minor]) => formatSigned(minor, currency)).join(', ');
}

export const descriptionKey = (item) => fold(item.values.NormalizedDescription || item.values.Description);

/** Учитываемые операции с тем же описанием и типом. */
export function similarTo(item, items) {
  const own = descriptionKey(item);
  return own ? items.filter((entry) => entry !== item && !entry.archived && entry.type === item.type && descriptionKey(entry) === own) : [];
}

/** 1 операция, 2 операции, 5 операций. */
export function plural(count, one, few, many) {
  const tens = count % 100;
  const units = count % 10;
  return tens > 10 && tens < 20 ? many : units === 1 ? one : units >= 2 && units <= 4 ? few : many;
}
/** «у 1 операции», «у 5 операций». */
export const ofOperations = (count) => `${count} ${count % 10 === 1 && count % 100 !== 11 ? 'операции' : 'операций'}`;
