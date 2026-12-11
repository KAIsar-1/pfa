/**
 * Минимальный список операций из листа Transactions.
 *
 * mountOperationsSection({ root, documentRef, loadTransactions }) -> { reload, destroy }
 *
 * loadTransactions() возвращает то же, что readSheet('Transactions'):
 * { rows: [{ rowNumber, values }] }. Модуль ничего не знает о сети и авторизации:
 * данные приходят только через loadTransactions. Весь текст выводится через textContent.
 */
import { mountDuplicatesReview } from './duplicates-review.js';

const DASH = '—';
const NBSP = '\u00A0';
const MINUS = '\u2212';
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Русские названия типов операций. Неизвестный тип показывается как есть. */
const TYPE_LABELS = Object.freeze({
  Expense: 'Расход',
  Income: 'Доход',
  Transfer: 'Перевод',
  Refund: 'Возврат',
  CashWithdrawal: 'Наличные',
  Investment: 'Инвестиция',
});

const TEXT = Object.freeze({
  title: 'Операции',
  // Тексты шапки, таблицы и подвала — из макета пары А (блок «06 / СПИСОК V1.0»).
  eyebrow: '06 / СПИСОК V1.0',
  subtitle: 'Минимальный список подтверждённых операций',
  badge: 'Только подтверждённые',
  caption: 'Подтверждённые операции',
  columns: ['Дата', 'Банк', 'Счёт', 'Описание', 'Тип', 'Сумма'],
  scrollHint: 'Таблицу можно прокрутить вправо.',
  footnote: 'Здесь только подтверждённые операции. Черновики и строки предпросмотра в список не попадают.',
  count: 'Всего операций',
  loadingTitle: 'Загрузка операций…',
  loadingText: 'Читаем данные из Google Таблицы.',
  emptyTitle: 'Операций пока нет',
  emptyText: 'Импортируйте выписку, и операции появятся здесь.',
  errorTitle: 'Не удалось загрузить операции',
  errorText: 'Проверьте подключение к Google Таблицам и повторите попытку.',
  retry: 'Повторить',
});

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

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
function typeLabel(value) {
  const text = textOrDash(value);
  return Object.hasOwn(TYPE_LABELS, text) ? TYPE_LABELS[text] : text;
}

/**
 * Amount — целое число минимальных единиц (тиын). Сумма показывается, только если
 * корректны Amount, Direction и Currency: знак или валюту не угадываем.
 */
export function formatAmount(values) {
  const { Amount: amount, Direction: direction, Currency: currency } = values;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return null;
  const dir = typeof direction === 'string' ? direction.trim().toLowerCase() : '';
  if (dir !== 'debit' && dir !== 'credit') return null;
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(code)) return null;

  const major = String(Math.floor(amount / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  const minor = String(amount % 100).padStart(2, '0');
  const sign = amount === 0 ? '' : dir === 'debit' ? MINUS : '+';
  const symbol = code === 'KZT' ? '₸' : code;
  return { text: `${sign}${major},${minor}${NBSP}${symbol}`, kind: amount === 0 ? 'zero' : dir };
}

function normalizeRow(entry) {
  const values = entry && typeof entry === 'object' && entry.values
    && typeof entry.values === 'object' && !Array.isArray(entry.values)
    ? entry.values
    : {};
  const date = parseDate(values.Date);
  return {
    rowNumber: entry && Number.isSafeInteger(entry.rowNumber) ? entry.rowNumber : 0,
    dateKey: date ? date.key : '',
    timeKey: parseTimeKey(values.Time),
    dateText: date ? date.text : DASH,
    bank: textOrDash(values.Bank),
    // номер счёта из одних цифр таблица может вернуть числом
    account: Number.isSafeInteger(values.AccountID) ? String(values.AccountID) : textOrDash(values.AccountID),
    description: textOrDash(values.Description),
    type: typeLabel(values.Type),
    amount: formatAmount(values),
  };
}

const compareDesc = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

/** Сначала новые: дата, затем время, затем номер строки. Без даты — в конец. */
function compareOperations(a, b) {
  return compareDesc(a.dateKey, b.dateKey)
    || compareDesc(a.timeKey, b.timeKey)
    || compareDesc(a.rowNumber, b.rowNumber);
}

export function mountOperationsSection({ root, documentRef = document, loadTransactions, loadPossibleDuplicates, resolveDuplicate } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (!documentRef || typeof documentRef.createElement !== 'function') throw new TypeError('documentRef обязателен.');
  if (typeof loadTransactions !== 'function') throw new TypeError('loadTransactions должен быть функцией.');

  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const withMissing = (className, text) => (text === DASH ? `${className} is-missing` : className);

  const section = make('section', 'card operations-section');
  section.setAttribute('aria-label', TEXT.title);
  const head = make('div', 'section-head operations-head');
  const titles = make('div', 'operations-titles');
  const countEl = make('p', 'operations-count', '');
  countEl.hidden = true;
  titles.append(
    make('div', 'eyebrow', TEXT.eyebrow),
    make('h2', 'operations-title', TEXT.title),
    make('p', 'muted operations-subtitle', TEXT.subtitle),
    countEl,
  );
  head.append(titles, make('span', 'pill good', TEXT.badge));
  const body = make('div', 'operations-body');
  section.append(head, body, make('p', 'muted tiny operations-footnote', TEXT.footnote));
  // W18: блок возможных дубликатов над списком, если связка умеет их читать и записывать решение.
  const reviewHost = make('div', 'duplicates-host');
  root.replaceChildren(reviewHost, section);
  let review = null;
  if (typeof loadPossibleDuplicates === 'function' && typeof resolveDuplicate === 'function') {
    review = mountDuplicatesReview({ root: reviewHost, documentRef, loadPossibleDuplicates, resolveDuplicate, onResolved: () => { reloadList(); }, autoload: false });
  }

  let generation = 0;
  let destroyed = false;
  const isCurrent = (id) => !destroyed && id === generation;

  function setCount(total) {
    if (total === null) {
      countEl.textContent = '';
      countEl.hidden = true;
    } else {
      countEl.textContent = `${TEXT.count}: ${total}`;
      countEl.hidden = false;
    }
  }

  function stateBox(className, role, title, text) {
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title));
    if (text) box.append(make('p', null, text));
    return box;
  }

  function show(node, { busy = false, total = null } = {}) {
    section.setAttribute('aria-busy', busy ? 'true' : 'false');
    setCount(total);
    body.replaceChildren(node);
  }

  const showLoading = () => show(stateBox('st operations-state', 'status', TEXT.loadingTitle, TEXT.loadingText), { busy: true });
  const showEmpty = () => show(stateBox('st operations-state', 'status', TEXT.emptyTitle, TEXT.emptyText), { total: 0 });

  function showError() {
    const box = stateBox('st err operations-state', 'alert', TEXT.errorTitle, TEXT.errorText);
    const actions = make('div', 'btns');
    const retry = make('button', 'secondary', TEXT.retry);
    retry.type = 'button';
    retry.addEventListener('click', () => { reload(); });
    actions.append(retry);
    box.append(actions);
    show(box);
  }

  /** Строка таблицы: Дата, Банк, Счёт, Описание, Тип, Сумма. */
  function buildRow(item) {
    const row = make('tr', 'operation-item');
    const amountText = item.amount ? item.amount.text : DASH;
    const amountClass = item.amount ? `operation-amount is-${item.amount.kind}` : 'operation-amount is-missing';
    row.append(
      make('td', withMissing('operation-date', item.dateText), item.dateText),
      make('td', withMissing('operation-bank', item.bank), item.bank),
      make('td', withMissing('operation-account', item.account), item.account),
      make('td', withMissing('operation-desc', item.description), item.description),
      make('td', withMissing('operation-type', item.type), item.type),
      make('td', amountClass, amountText),
    );
    return row;
  }

  /** Таблица как в макете: прокрутка внутри .table-wrap, подпись для экранного диктора. */
  function buildTable(items) {
    const wrap = make('div', 'tw');
    const region = make('div', 'table-wrap');
    region.setAttribute('role', 'region');
    region.setAttribute('tabindex', '0');
    region.setAttribute('aria-label', TEXT.caption);
    const table = make('table', 'operations-table');
    const headRow = make('tr');
    for (const label of TEXT.columns) {
      const th = make('th', null, label);
      th.setAttribute('scope', 'col');
      headRow.append(th);
    }
    const thead = make('thead');
    thead.append(headRow);
    const tbody = make('tbody');
    for (const item of items) tbody.append(buildRow(item));
    table.append(make('caption', 'sr-only', TEXT.caption), thead, tbody);
    region.append(table);
    wrap.append(region);
    const box = make('div', 'operations-table-box');
    box.append(wrap, make('p', 'muted tiny scroll-hint', TEXT.scrollHint));
    return box;
  }

  function showResult(result) {
    const rows = result && typeof result === 'object' ? result.rows : null;
    if (!Array.isArray(rows)) { showError(); return; }
    // W18: операция, отмеченная как дубликат (Status Archived), в список и счётчик не входит.
    const visible = rows.filter((entry) => entry?.values?.Status !== 'Archived');
    if (visible.length === 0) { showEmpty(); return; }
    const items = visible.map(normalizeRow).sort(compareOperations);
    show(buildTable(items), { total: visible.length });
  }

  async function run(id) {
    let result;
    try {
      result = await loadTransactions();
    } catch {
      if (isCurrent(id)) showError();
      return;
    }
    if (!isCurrent(id)) return;
    try {
      showResult(result);
    } catch {
      showError();
    }
  }

  /** Всегда выполняется; промис не отклоняется и завершается после этой попытки (даже устаревшей). */
  function reload() {
    const listDone = reloadList();
    review?.reload();
    return listDone;
  }

  function reloadList() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    const id = generation;
    showLoading();
    return run(id);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    review?.destroy();
    reviewHost.remove();
    section.remove();
  }

  // Список читается первым, затем блок дубликатов.
  reload();
  return Object.freeze({ reload, destroy });
}
