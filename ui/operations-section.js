/**
 * Раздел «Операции»: список из листа Transactions с поиском, фильтрами, сортировкой и выбором нескольких.
 *
 * mountOperationsSection({ root, documentRef, loadTransactions, editor, onChanged, actionsRoot }) -> { reload, show, destroy }
 * actionsRoot — место для кнопки «+ Трата» в заголовке страницы; show({ accounts, month, type, category }) —
 * открыть список с этими фильтрами, остальные сброшены (переходы со «Счетов» и «Главной»).
 * onChanged(result) — правка записана: «Требуют проверки» обновляет свои карточки без чтения таблицы.
 *
 * loadTransactions() возвращает то же, что readSheet('Transactions'): { rows: [{ rowNumber, values }] }.
 * editor (js/sheets-link.js) — категории, история и запись правок; без него список только для чтения.
 * Модуль ничего не знает о сети и авторизации. Весь текст выводится через textContent.
 */
import { OPENING_TYPE, isAnyOpening as isOpening } from '../js/cash-account.js';
import { createDialogs } from './dialogs.js';
import { createIcon } from './icons.js';
import { createOperationEditor } from './operation-editor.js';
import {
  DASH, DEFAULT_FILTERS, DEFAULT_SORT, accountLabels, categoryView, findItems, formatSigned, hiddenAccounts, isEditable, mergeRows, monthTitle, monthsOf,
  sumText, toItem, totalsOf, typeLabel,
} from './operations-model.js';

export { formatAmount, parseDate } from './operations-model.js';

export const PAGE_SIZE = 50;
const LONG_PRESS_MS = 450;
const PHONE = '(max-width: 600px)';

const TEXT = Object.freeze({
  title: 'Операции',
  caption: 'Найденные операции',
  columns: [['date', 'Дата'], ['description', 'Описание'], ['category', 'Категория'], ['account', 'Счёт'], ['amount', 'Сумма']],
  footnote: 'Переводы между своими счетами не входят в доходы и расходы. Операций отменённых импортов в списке нет.',
  count: 'Найдено операций',
  loadingTitle: 'Загрузка операций…',
  loadingText: 'Читаем данные из Google Таблицы.',
  emptyTitle: 'Операций пока нет',
  emptyText: 'Они появятся после первой выписки: нажмите «Загрузить выписку» вверху.',
  errorTitle: 'Не удалось загрузить операции',
  errorText: 'Проверьте подключение к Google Таблицам и повторите попытку.',
  retry: 'Повторить',
  nothingTitle: 'Ничего не найдено',
  nothingText: 'Измените запрос или сбросьте фильтры.',
  reset: 'Сбросить фильтры',
  readOnly: 'Категории и история не загрузились, поэтому операции сейчас нельзя менять.',
});
const SORTS = [['date:-1', 'Сначала новые'], ['date:1', 'Сначала старые'], ['amount:1', 'Крупные списания'], ['amount:-1', 'Крупные поступления']];
const TYPE_FILTERS = [['Expense', 'Расходы'], ['Income', 'Доходы'], ['Transfer', 'Переводы'], ['Refund', 'Возвраты']];
const cell = (value) => (value == null ? '' : String(value));

export function mountOperationsSection({ root, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadTransactions, editor = null, onChanged = null, actionsRoot = null } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (!documentRef || typeof documentRef.createElement !== 'function') throw new TypeError('documentRef обязателен.');
  if (typeof loadTransactions !== 'function') throw new TypeError('loadTransactions должен быть функцией.');

  const section = documentRef.createElement('section');
  section.className = 'operations-section';
  section.setAttribute('aria-label', TEXT.title);
  const dialogs = createDialogs({ host: section, documentRef, windowRef });
  const { make, button } = dialogs;
  const icon = (name) => createIcon(documentRef, name);

  // ---- состояние ----
  let generation = 0;
  let destroyed = false;
  let loading = false;
  let items = [];             // все операции, кроме операций отменённых импортов
  let context = null;         // { categories, events, imports, accounts } или null: правка недоступна
  let labels = new Map();     // подписи счетов
  let hidden = new Set();     // скрытые счета: в фильтре их нет
  let found = [];
  let filters = { ...DEFAULT_FILTERS };
  let sort = { ...DEFAULT_SORT };
  let limit = PAGE_SIZE;
  let selecting = false;      // телефон: режим выбора включён кнопкой или удержанием
  let lastPicked = null;
  let selectAllBox = null;
  let pressTimer = null;
  const accounts = new Set();
  const selected = new Set();
  const rowNodes = new Map(); // id -> { row, box, opener }
  const sortButtons = new Map();
  const phone = windowRef?.matchMedia?.(PHONE) ?? null;

  const isCurrent = (id) => !destroyed && id === generation;
  const isPhone = () => phone?.matches === true;
  const canEdit = () => Boolean(editor && context);
  const canPick = (item) => canEdit() && isEditable(item) && !item.archived && !isOpening(item.values);
  const isSelecting = () => selecting || selected.size > 0;
  const picked = () => items.filter((item) => selected.has(item.id));

  // ---- каркас ----
  // Заголовок «Операции» — это h1 страницы (ui/app.js), здесь его не повторяем.
  const countEl = make('p', 'operations-count sr-only', '');
  countEl.setAttribute('role', 'status');
  countEl.hidden = true;
  const toolbar = make('div', 'toolbar');
  toolbar.hidden = true;
  const warning = make('div', 'operations-warning');
  const stats = make('div', 'stats operations-stats');
  stats.hidden = true;
  const selbar = make('div', 'selbar');
  selbar.hidden = true;
  const body = make('div', 'operations-body');
  const actbar = make('div', 'actbar');
  actbar.hidden = true;
  section.append(countEl, toolbar, warning, stats, selbar, body, actbar, make('p', 'muted tiny operations-footnote', TEXT.footnote));
  root.replaceChildren(section);

  const edit = createOperationEditor({
    dialogs, editor, onApplied, focusItem,
    state: () => ({ items, labels, categories: context?.categories ?? [], events: context?.events ?? [], imports: context?.imports ?? [], accounts: context?.accounts ?? [] }),
    onStale: () => { reload(); },
    onCategories(rows) { if (context) { context.categories = rows; refreshFilters(); render(); } },
  });

  const spendButton = button('secondary', '+ Трата', () => edit.cash.spend({ returnFocus: () => spendButton }));
  spendButton.setAttribute('aria-label', 'Записать трату наличными');
  spendButton.hidden = true;
  actionsRoot?.replaceChildren(spendButton);

  // ---- панель поиска и фильтров ----
  const search = make('input', 'field is-wide');
  search.type = 'search';
  search.value = '';
  search.placeholder = 'Описание, сумма, комментарий';
  search.setAttribute('aria-label', 'Поиск операций');
  search.addEventListener('input', () => { filters.query = search.value; refilter(); });

  function select(label, className, onChange) {
    const node = make('select', `field${className ? ` ${className}` : ''}`);
    node.setAttribute('aria-label', label);
    node.addEventListener('change', () => onChange(node.value));
    return node;
  }
  function fill(node, options, value) {
    node.replaceChildren(...options.map(([key, text]) => {
      const option = make('option', null, text);
      option.value = key;
      return option;
    }));
    node.value = value;
  }
  const monthSelect = select('Период', '', (value) => { filters.month = value; refilter(); });
  const accountButton = button('field account-filter', undefined, openAccounts);
  accountButton.setAttribute('aria-haspopup', 'dialog');
  const typeSelect = select('Тип операции', 'is-more', (value) => { filters.type = value; refilter(); });
  const categorySelect = select('Категория', 'is-more', (value) => { filters.category = value; refilter(); });
  const sortSelect = select('Сортировка', 'is-more phone-only', (value) => { const [key, dir] = value.split(':'); sort = { key, dir: Number(dir) }; render(); });
  const archivedLabel = make('label', 'chk-chip is-more');
  const archivedBox = make('input');
  archivedBox.type = 'checkbox';
  archivedBox.addEventListener('change', () => { filters.archived = archivedBox.checked === true; refilter(); });
  archivedLabel.append(archivedBox, make('span', null, 'Показать исключённые'));
  const moreButton = button('secondary phone-only', 'Фильтры', () => {
    const open = moreButton.getAttribute('aria-expanded') !== 'true';
    moreButton.setAttribute('aria-expanded', String(open));
    toolbar.className = open ? 'toolbar is-open' : 'toolbar';
  });
  moreButton.setAttribute('aria-expanded', 'false');
  const startSelect = button('secondary phone-only', 'Выбрать', () => { selecting = true; syncSelection(); });
  toolbar.append(search, monthSelect, accountButton, moreButton, startSelect, typeSelect, categorySelect, sortSelect, archivedLabel);

  function refreshFilters() {
    labels = accountLabels(items, context?.accounts, { imports: context?.imports });
    hidden = hiddenAccounts(context?.accounts);
    for (const key of [...accounts]) if (!labels.has(key) || hidden.has(key)) accounts.delete(key);
    const months = monthsOf(items);
    if (filters.month && !months.includes(filters.month)) filters.month = '';
    fill(monthSelect, [['', 'Весь период'], ...months.map((month) => [month, monthTitle(month)])], filters.month);
    const known = new Set(TYPE_FILTERS.map(([key]) => key));
    const others = [...new Set(items.map((item) => item.type))].filter((type) => type !== DASH && type !== OPENING_TYPE && !known.has(type));
    if (filters.type && !known.has(filters.type) && !others.includes(filters.type)) filters.type = '';
    fill(typeSelect, [['', 'Все типы'], ...TYPE_FILTERS, ...others.map((type) => [type, typeLabel(type)])], filters.type);
    const categories = (context?.categories ?? []).map((row) => [cell(row.CategoryID), cell(row.Name)]);
    if (filters.category && (!context || (filters.category !== 'none' && !categories.some(([id]) => id === filters.category)))) filters.category = '';
    fill(categorySelect, [['', 'Все категории'], ['none', 'Без категории'], ...categories], filters.category);
    categorySelect.hidden = !context;
    archivedLabel.hidden = !context;
    if (!context) { filters.archived = false; archivedBox.checked = false; }
  }

  function syncToolbar() {
    const names = [...accounts].map((key) => labels.get(key));
    const text = names.length === 0 ? 'Все счета' : names.length === 1 ? names[0] : `Счетов: ${names.length}`;
    const arrow = make('span', null, '▾');
    arrow.setAttribute('aria-hidden', 'true');
    accountButton.replaceChildren(make('span', 'account-name', text), arrow);
    accountButton.setAttribute('aria-label', `Фильтр по счетам: ${text}`);
    accountButton.className = `field account-filter${names.length ? ' is-on' : ''}`;
    const active = [filters.type, filters.category, filters.archived].filter(Boolean).length;
    moreButton.textContent = active ? `Фильтры: ${active}` : 'Фильтры';
    const key = `${sort.key}:${sort.dir}`;
    fill(sortSelect, SORTS.some(([value]) => value === key) ? SORTS : [...SORTS, [key, 'По другому столбцу']], key);
  }

  function openAccounts() {
    const rows = [...labels].filter(([key]) => !hidden.has(key)).map(([key, label]) => {
      const row = make('label', 'check is-option');
      const input = make('input');
      input.type = 'checkbox';
      input.checked = accounts.has(key);
      input.addEventListener('change', () => { if (input.checked) accounts.add(key); else accounts.delete(key); refilter(); });
      row.append(input, make('span', null, label));
      return row;
    });
    dialogs.open({
      title: 'Счета', body: rows, returnFocus: () => accountButton,
      foot: (view) => [button('secondary', 'Все счета', () => { accounts.clear(); refilter(); view.close(); }), button('primary', 'Готово', view.close)],
    });
  }

  function resetFilters() {
    filters = { ...DEFAULT_FILTERS };
    accounts.clear();
    for (const node of [search, monthSelect, typeSelect, categorySelect]) node.value = '';
    archivedBox.checked = false;
    refilter();
    search.focus?.();
  }

  /** Список с готовыми фильтрами; всё, что не названо, сброшено. */
  function show({ accounts: keys = [], month = '', type = '', category = '' } = {}) {
    filters = { ...DEFAULT_FILTERS, month, type, category };
    accounts.clear();
    for (const key of keys) accounts.add(key);
    search.value = '';
    monthSelect.value = month;
    typeSelect.value = type;
    categorySelect.value = category;
    archivedBox.checked = false;
    if (items.length) refilter();
  }

  function refilter() {
    limit = PAGE_SIZE;
    clearSelection();
    render();
  }

  // ---- состояния загрузки ----
  function setCount(total) {
    countEl.textContent = total === null ? '' : `${TEXT.count}: ${total}`;
    countEl.hidden = total === null;
  }

  function stateBox(className, role, title, text) {
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title));
    if (text) box.append(make('p', null, text));
    return box;
  }

  function showState(node, { busy = false, total = null } = {}) {
    section.setAttribute('aria-busy', busy ? 'true' : 'false');
    items = [];
    found = [];
    rowNodes.clear();
    selectAllBox = null;
    clearSelection();
    toolbar.hidden = true;
    stats.hidden = true;
    warning.replaceChildren();
    setCount(total);
    body.replaceChildren(node);
  }

  const showLoading = () => showState(stateBox('st operations-state', 'status', TEXT.loadingTitle, TEXT.loadingText), { busy: true });
  const showEmpty = () => showState(stateBox('st operations-state', 'status', TEXT.emptyTitle, TEXT.emptyText), { total: 0 });

  function buttonRow(text, onClick) {
    const row = make('div', 'btns');
    row.append(button('secondary', text, onClick));
    return row;
  }

  function showError() {
    const box = stateBox('st err operations-state', 'alert', TEXT.errorTitle, TEXT.errorText);
    box.append(buttonRow(TEXT.retry, () => { reload(); }));
    showState(box);
  }

  // ---- список ----
  const lookOf = (item) => categoryView(item, context?.categories ?? null);
  const missing = (className, text) => (text === DASH ? `${className} is-missing` : className);
  const amountNode = (tagName, item) => make(tagName, `operation-amount is-${item.amount ? item.amount.kind : 'missing'}`, item.amount ? item.amount.text : DASH);
  const archivedTag = (item) => (item.archived ? [make('span', 'pill flag', 'Исключена')] : []);

  function buildRow(item) {
    const row = make('tr', `operation-item${item.archived ? ' is-archived' : ''}`);
    const active = canEdit();
    let box = null;
    let opener = null;
    if (active) {
      const cellNode = make('td', 'ck');
      if (canPick(item)) {
        const label = make('label');
        box = make('input');
        box.type = 'checkbox';
        box.setAttribute('aria-label', `Выбрать: ${item.description}, ${item.amount ? item.amount.text : DASH}`);
        box.addEventListener('click', (event) => toggle(item.id, event?.shiftKey === true));
        label.append(box);
        cellNode.append(label);
      }
      cellNode.addEventListener('click', (event) => event.stopPropagation()); // нажатие рядом с галочкой карточку не открывает
      row.append(cellNode);
    }
    const desc = make('td', missing('operation-desc', item.description));
    if (active) {
      // отдельная кнопка нужна клавиатуре; мышью карточку открывает вся строка
      opener = button('rowbtn', item.description, (event) => { event?.stopPropagation(); edit.openCard(item); });
      desc.append(opener);
      row.addEventListener('click', () => edit.openCard(item));
    } else {
      desc.textContent = item.description;
    }
    if (item.comment) desc.append(make('small', 'operation-comment', item.comment));
    desc.append(...archivedTag(item));
    const look = lookOf(item);
    const category = make('td', missing('operation-type', look.text));
    category.append(edit.tag(look));
    const label = labels.get(item.accountKey) ?? DASH;
    const account = make('td', missing('operation-account', label), label);
    if (!hidden.has(item.accountKey)) account.setAttribute('title', item.account);
    row.append(make('td', missing('operation-date', item.dateText), item.dateText), desc, category, account, amountNode('td', item));
    if (item.id) rowNodes.set(item.id, { row, box, opener });
    return row;
  }

  function selectAllHead(list) {
    const th = make('th', 'ck');
    th.setAttribute('scope', 'col');
    const label = make('label');
    selectAllBox = make('input');
    selectAllBox.type = 'checkbox';
    selectAllBox.setAttribute('aria-label', 'Выбрать все операции на экране');
    const box = selectAllBox;
    box.addEventListener('change', () => {
      for (const item of list.filter(canPick)) { if (box.checked) selected.add(item.id); else selected.delete(item.id); }
      syncSelection();
    });
    label.append(box);
    th.append(label);
    return th;
  }

  function sortHead(key, text) {
    const th = make('th', null);
    th.setAttribute('scope', 'col');
    const active = sort.key === key;
    if (active) th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending');
    const sorter = button('sort', text, () => {
      sort = active ? { key, dir: -sort.dir } : { key, dir: key === 'date' ? -1 : 1 };
      render();
      sortButtons.get(key)?.focus?.();
    });
    const arrow = make('span', 'arr');
    arrow.setAttribute('aria-hidden', 'true');
    sorter.append(arrow);
    sortButtons.set(key, sorter);
    th.append(sorter);
    return th;
  }

  function buildTable(list) {
    const table = make('table', `operations-table${canEdit() ? ' is-active' : ''}`);
    const headRow = make('tr');
    if (canEdit()) headRow.append(selectAllHead(list));
    headRow.append(...TEXT.columns.map(([key, text]) => sortHead(key, text)));
    const thead = make('thead');
    thead.append(headRow);
    const tbody = make('tbody');
    tbody.append(...list.map(buildRow));
    table.append(make('caption', 'sr-only', TEXT.caption), thead, tbody);
    const region = make('div', 'table-wrap');
    region.append(table);
    const card = make('div', 'card operations-table-box');
    card.append(region);
    if (canEdit()) card.append(make('p', 'muted tiny table-hint', 'Shift и нажатие на галочку выбирают операции подряд.'));
    return card;
  }

  /** Телефон: операции — кнопки, по дням. Нажатие открывает карточку, удержание начинает выбор. */
  function buildCards(list) {
    const box = make('div', 'op-days');
    if (canEdit()) box.append(make('p', 'muted tiny phone-hint', 'Нажмите, чтобы открыть. Удерживайте, чтобы выбрать несколько.'));
    let day = null;
    let group = null;
    for (const item of list) {
      const title = sort.key === 'date' ? item.dateText : '';
      if (!group || day !== title) {
        day = title;
        if (title) box.append(make('h2', 'op-day', title));
        group = make('div', 'card op-list');
        box.append(group);
      }
      const row = make(canEdit() ? 'button' : 'div', `operation-item opc${item.archived ? ' is-archived' : ''}`);
      const text = make('span', 'op-text');
      const note = make('span', 'op-note');
      if (!title) note.append(make('span', 'operation-date', item.dateText));
      note.append(edit.tag(lookOf(item)), make('span', 'operation-account', labels.get(item.accountKey) ?? DASH));
      text.append(make('span', missing('operation-desc', item.description), item.description), note);
      if (item.comment) text.append(make('span', 'operation-comment', item.comment));
      text.append(...archivedTag(item));
      row.append(make('span', `ckbox${canPick(item) ? '' : ' is-off'}`), text, amountNode('span', item));
      if (canEdit()) {
        row.type = 'button';
        bindPress(row, item);
        if (item.id) rowNodes.set(item.id, { row, box: null, opener: row });
      }
      group.append(row);
    }
    return box;
  }

  const stopPress = () => { if (pressTimer !== null) clearTimeout(pressTimer); pressTimer = null; };
  function bindPress(row, item) {
    let held = false;
    let from = null;
    row.addEventListener('pointerdown', (event) => {
      held = false;
      from = { x: event.clientX, y: event.clientY };
      stopPress();
      if (!canPick(item)) return;
      pressTimer = setTimeout(() => {
        pressTimer = null;
        held = true;
        selecting = true;
        if (!selected.has(item.id)) toggle(item.id);
        else syncSelection();
        windowRef?.navigator?.vibrate?.(12);
      }, LONG_PRESS_MS);
    });
    row.addEventListener('pointermove', (event) => { if (from && Math.abs(event.clientX - from.x) + Math.abs(event.clientY - from.y) > 8) stopPress(); });
    for (const name of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(name, stopPress);
    row.addEventListener('contextmenu', (event) => event.preventDefault()); // системное меню перебивает удержание
    row.addEventListener('click', () => {
      if (held) { held = false; return; }
      if (!isSelecting()) edit.openCard(item);
      else if (canPick(item)) toggle(item.id);
    });
  }

  function renderStats() {
    const totals = [...totalsOf(found, items)];
    const line = (pick) => totals.filter(([, total]) => pick(total) !== 0).map(([currency, total]) => formatSigned(pick(total), currency)).join(', ') || '0';
    const tile = (label, value, className) => { const box = make('div'); box.append(make('small', null, label), make('b', className, value)); return box; };
    stats.replaceChildren(tile('Найдено', String(found.length)), tile('Доходы', line((total) => total.income), 'is-credit'), tile('Расходы', line((total) => -total.expense)));
    stats.hidden = false;
  }

  function render() {
    spendButton.hidden = !canEdit();
    if (!items.length) return;
    rowNodes.clear();
    sortButtons.clear();
    selectAllBox = null;
    stopPress();
    found = findItems(items, { filters, accounts, sort, categories: context?.categories ?? null, labels });
    toolbar.hidden = false;
    syncToolbar();
    renderStats();
    setCount(found.length);
    if (!found.length) {
      const box = stateBox('st operations-state', 'status', TEXT.nothingTitle, TEXT.nothingText);
      box.append(buttonRow(TEXT.reset, resetFilters));
      body.replaceChildren(box);
      syncSelection();
      return;
    }
    const part = found.slice(0, limit);
    const nodes = [isPhone() ? buildCards(part) : buildTable(part)];
    const left = found.length - part.length;
    if (left > 0) {
      nodes.push(button('secondary is-full', `Показать ещё (осталось ${left})`, () => {
        const next = found[limit];
        limit += PAGE_SIZE;
        render();
        focusItem(next.id);
      }));
    }
    body.replaceChildren(...nodes);
    syncSelection();
  }

  function focusItem(id) {
    rowNodes.get(id)?.opener?.focus?.({ preventScroll: true });
  }

  // ---- выбор нескольких: меняются только классы и галочки, список не перерисовывается ----
  function toggle(id, range = false) {
    const start = range && lastPicked !== null ? found.findIndex((item) => item.id === lastPicked) : -1;
    if (start >= 0) {
      const end = found.findIndex((item) => item.id === id);
      for (const item of found.slice(Math.min(start, end), Math.max(start, end) + 1)) if (canPick(item)) selected.add(item.id);
    } else if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    lastPicked = id;
    syncSelection();
  }

  function clearSelection() {
    selected.clear();
    selecting = false;
    lastPicked = null;
    syncSelection();
  }

  const selectedCount = make('b', null, '');
  const selectedSum = make('span', 'muted', '');
  const selectAll = button('linkbtn', '', () => {
    const all = found.filter(canPick);
    if (all.every((item) => selected.has(item.id))) { clearSelection(); return; }
    for (const item of all) selected.add(item.id);
    syncSelection();
  });
  const closeSelection = button('round', undefined, () => {
    const id = lastPicked;
    clearSelection();
    if (id) focusItem(id);
  });
  closeSelection.setAttribute('aria-label', 'Снять выбор');
  closeSelection.append(icon('close'));
  const selectedText = make('div', 'selbar-text');
  selectedText.setAttribute('role', 'status');
  selectedText.append(selectedCount, selectedSum);
  selbar.append(closeSelection, selectedText, selectAll);
  const action = (name, text, className, run) => {
    const node = button(className, undefined, () => run(picked()));
    node.append(icon(name), make('span', null, text));
    return node;
  };
  // правая рука: самое частое действие крайнее справа
  const actions = [
    action('ban', 'Исключить', 'is-danger', (list) => edit.exclude(list)),
    action('note', 'Комментарий', null, (list) => edit.bulkComment(list)),
    action('swap', 'Тип', null, (list) => edit.bulkType(list)),
    action('tag', 'Категория', null, (list) => edit.bulkCategory(list)),
  ];
  actbar.setAttribute('role', 'group');
  actbar.setAttribute('aria-label', 'Действия с выбранными операциями');
  actbar.append(...actions);

  function syncSelection() {
    const on = isSelecting();
    for (const [id, { row, box, opener }] of rowNodes) {
      const isOn = selected.has(id);
      row.className = row.className.replace(/ is-selected/g, '') + (isOn ? ' is-selected' : '');
      if (box) box.checked = isOn;
      else if (opener === row && on) row.setAttribute('aria-pressed', String(isOn));
      else if (opener === row) row.removeAttribute('aria-pressed');
    }
    if (selectAllBox) {
      const boxes = [...rowNodes.values()].map((node) => node.box).filter(Boolean);
      const count = boxes.filter((box) => box.checked).length;
      selectAllBox.checked = count > 0 && count === boxes.length;
      selectAllBox.indeterminate = count > 0 && count < boxes.length;
      selectAllBox.disabled = boxes.length === 0;
    }
    section.className = `operations-section${on ? ' is-selecting' : ''}`;
    selbar.hidden = !on;
    actbar.hidden = !on;
    startSelect.hidden = !canEdit();
    startSelect.disabled = on;
    if (!on) return;
    const list = picked();
    const total = found.filter(canPick).length;
    selectedCount.textContent = list.length ? `Выбрано: ${list.length}` : 'Выберите операции';
    selectedSum.textContent = sumText(list);
    selectAll.textContent = list.length > 0 && list.length === total ? 'Снять выбор' : `Выбрать все ${total}`;
    for (const node of actions) node.disabled = list.length === 0;
  }
  // Escape снимает выбор; в открытом окне он закрывает только окно.
  section.addEventListener('keydown', (event) => { if (event.key === 'Escape' && isSelecting() && !event.target.closest('dialog')) clearSelection(); });

  // ---- данные ----
  /** Правка записана: строки и история меняются на месте, без повторного чтения таблицы. */
  function onApplied(result) {
    onChanged?.(result);
    if (destroyed || !context) return;
    const known = new Set(context.events.map((event) => event.ChangeID));
    context.events.push(...result.events.filter((event) => !known.has(event.ChangeID)));
    if (result.accounts) context.accounts = result.accounts;
    items = mergeRows(items, result.transactions);
    section.setAttribute('aria-busy', 'false');
    refreshFilters();
    clearSelection();
    render();
    if (loading) reload(); // список перечитывался во время записи и мог получить прежние строки
  }

  function showResult(result, loaded) {
    const rows = result && typeof result === 'object' ? result.rows : null;
    if (!Array.isArray(rows)) { showError(); return; }
    context = loaded;
    const cancelled = new Set((context?.imports ?? []).filter((entry) => entry.ImportStatus === 'Cancelled').map((entry) => cell(entry.ImportID)));
    // Операции отменённых импортов не показываем совсем; остальные исключённые открывает галочка.
    items = rows.map(toItem).filter((item) => !item.archived || (context && !cancelled.has(cell(item.values.ImportID))));
    spendButton.hidden = !canEdit();
    if (!items.length) { showEmpty(); return; }
    section.setAttribute('aria-busy', 'false');
    refreshFilters();
    if (editor && !context) {
      const box = make('div', 'notice warning banner');
      box.setAttribute('role', 'alert');
      box.append(make('p', null, TEXT.readOnly), buttonRow(TEXT.retry, () => { reload(); }));
      warning.replaceChildren(box);
    }
    render();
  }

  async function run(id) {
    loading = true;
    let result;
    let loaded = null;
    try {
      // Без категорий и истории список всё равно полезен: тогда он только для чтения.
      const extra = editor ? Promise.resolve().then(() => editor.load()).catch(() => null) : null;
      result = await loadTransactions();
      if (extra) loaded = await extra;
    } catch {
      if (isCurrent(id)) { loading = false; showError(); }
      return;
    }
    if (!isCurrent(id)) return;
    loading = false;
    try {
      showResult(result, loaded);
    } catch {
      showError();
    }
  }

  /** Всегда выполняется; промис не отклоняется и завершается после этой попытки (даже устаревшей). */
  function reload() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    const id = generation;
    showLoading();
    return run(id);
  }

  const onLayout = () => { if (!destroyed) render(); };
  phone?.addEventListener?.('change', onLayout);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    stopPress();
    phone?.removeEventListener?.('change', onLayout);
    dialogs.destroy();
    spendButton.remove();
    section.remove();
  }

  reload();
  return Object.freeze({ reload, show, destroy });
}
