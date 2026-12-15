/**
 * QUEUE-20 (W67): «Бюджеты» — план и факт за месяц и по месяцам.
 *
 * mountBudgetsSection({ root, documentRef, loadTransactions, editor, onChanged, actionsRoot, openOperations, today }) -> { reload, show, destroy }
 *   openOperations({ accounts, month, type, category }) — вызывается перед переходом по ссылке в «Операции»;
 *   show({ month, accounts }) — открыть месяц с фильтром по счетам (переход с «Главной»).
 * Сети и входа модуль не знает. Весь текст выводится через textContent.
 */
import { createAccountFilter } from './account-filter.js';
import { finishedImports } from './accounts-model.js';
import { createBudgetForm } from './budget-form.js';
import { budgetBook, lookOf } from './budgets-model.js';
import { todayOf } from './cash-form.js';
import { barOf, createSvg } from './charts.js';
import { createDialogs } from './dialogs.js';
import { NO_CATEGORY, dataRange, dayText, monthShort } from './home-model.js';
import { createOperationEditor } from './operation-editor.js';
import { DASH, accountLabels, formatShort, hiddenAccounts, mergeRows, monthTitle, toItem } from './operations-model.js';

const VIEWS = [['month', 'Месяц'], ['months', 'По месяцам']];
const cell = (value) => (value == null ? '' : String(value));

export function mountBudgetsSection({ root, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadTransactions, editor, onChanged = () => {}, actionsRoot = null, openOperations = () => {}, today = todayOf } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadTransactions !== 'function' || !editor) throw new TypeError('loadTransactions и editor обязательны.');
  const section = documentRef.createElement('section');
  section.className = 'operations-section budgets-section';
  section.setAttribute('aria-label', 'Бюджеты');
  const dialogs = createDialogs({ host: section, documentRef, windowRef });
  const { make, button } = dialogs;
  const svg = createSvg(documentRef);

  let generation = 0;
  let destroyed = false;
  let loading = false;
  let items = [];
  let context = null;      // { categories, events, imports, accounts }
  let rows = [];           // строки листа Budgets
  let book = null;
  let month = null;        // null — ещё не выбирали: последний месяц с операциями
  let view = 'month';
  let category = null;     // телефон: категория в «По месяцам»
  const accounts = new Set();
  const openers = new Map(); // id лимита -> кнопка

  const toolbar = make('div', 'toolbar');
  toolbar.hidden = true;
  const tabs = make('div', 'tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Вид бюджета');
  const tabNodes = VIEWS.map(([key, name]) => button('tab', name, () => { view = key; render(); }));
  tabs.append(...tabNodes);
  const filter = createAccountFilter({ dialogs, accounts, onChange: () => render() });
  toolbar.append(tabs, filter.node);
  const body = make('div');
  section.append(toolbar, body);
  root.replaceChildren(section);
  const add = button('secondary', '+ Добавить лимит', () => form.open({ month, returnFocus: () => add }));
  add.hidden = true;
  actionsRoot?.replaceChildren(add);

  const edit = createOperationEditor({
    dialogs, editor, onApplied, focusItem: () => add.focus?.({ preventScroll: true }),
    state: () => ({ items, labels: accountLabels(items, context?.accounts, { imports: context?.imports }), categories: context?.categories ?? [], events: context?.events ?? [], imports: context?.imports ?? [], accounts: context?.accounts ?? [] }),
    onStale: () => { reload(); },
    onCategories(next) { if (context) { context.categories = next; render(); } },
  });
  const form = createBudgetForm({ dialogs, documentRef, edit, editor, book: () => book, openOperations });

  // ---- данные ----
  function reload() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    loading = true;
    section.setAttribute('aria-busy', 'true');
    if (!context) showState('st', 'status', 'Загрузка бюджетов…', 'Читаем данные из Google Таблицы.');
    return run(generation);
  }
  async function run(id) {
    let loaded = null;
    let problem = '';
    try {
      const [sheet, extra, budgets] = await Promise.all([loadTransactions(), editor.load(), editor.loadBudgets()]);
      if (Array.isArray(sheet?.rows) && extra && Array.isArray(budgets)) loaded = { rows: sheet.rows, extra, budgets };
    } catch (error) {
      if (error?.code === 'INVALID_SHEET_VALUE') problem = error.message; // называет лист и строку, но не значение
    }
    if (destroyed || id !== generation) return;
    loading = false;
    section.setAttribute('aria-busy', 'false');
    if (!loaded) {
      if (context) { dialogs.toast('Не удалось обновить бюджеты. На экране то, что загрузилось раньше.', { error: true, action: { label: 'Повторить', run: reload } }); return; }
      showState('st err', 'alert', 'Не удалось загрузить бюджеты', problem || 'Проверьте подключение к Google Таблицам и повторите попытку.', button('secondary', 'Повторить', () => { reload(); }));
      return;
    }
    context = loaded.extra;
    rows = loaded.budgets;
    const cancelled = new Set(context.imports.filter((row) => row.ImportStatus === 'Cancelled').map((row) => cell(row.ImportID)));
    items = loaded.rows.map(toItem).filter((item) => !item.archived || !cancelled.has(cell(item.values.ImportID)));
    render();
  }
  /** Лимит записан: экран пересчитывается без чтения таблицы. */
  function onApplied(result) {
    onChanged(result);
    if (destroyed || !context) return;
    const known = new Set(context.events.map((event) => event.ChangeID));
    context.events.push(...result.events.filter((event) => !known.has(event.ChangeID)));
    if (result.budgets) rows = result.budgets;
    items = mergeRows(items, result.transactions);
    render();
    if (loading) reload(); // таблица перечитывалась во время записи и могла отдать прежние строки
  }

  // ---- каркас экрана ----
  function showState(className, role, title, text, action = null) {
    toolbar.hidden = true;
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title), make('p', null, text));
    if (action) { const row = make('div', 'btns'); row.append(action); box.append(row); }
    body.replaceChildren(box);
  }

  function render() {
    if (!context) return;
    const labels = accountLabels(items, context.accounts, { imports: context.imports });
    const hidden = hiddenAccounts(context.accounts);
    filter.drop(labels, hidden);
    book = budgetBook(items, context, rows, { accounts, today: today() });
    if (month === null || !book.months.includes(month)) month = book.latest;
    openers.clear();
    add.hidden = false;
    const skipped = book.skipped ? [make('p', 'muted tiny', `В листе Budgets есть строки с ошибкой: ${book.skipped}. Они не показаны: нет месяца, категории или суммы, общий лимит не в тенге или такой лимит уже есть.`)] : [];
    if (!book.rowsShown.length) {
      showState('st', 'status', 'Бюджет пока не с чем сравнить', 'Лимит можно задать сразу, а расходы появятся после первой выписки.');
      body.append(...skipped);
      return;
    }
    toolbar.hidden = false;
    filter.update(labels, hidden);
    VIEWS.forEach(([key], index) => {
      tabNodes[index].className = `tab${key === view ? ' is-on' : ''}`;
      tabNodes[index].setAttribute('aria-pressed', String(key === view));
    });
    body.replaceChildren(...(view === 'month' ? monthView() : monthsView()), ...skipped);
    const table = body.querySelector?.('.budget-table');
    if (table) table.scrollLeft = table.scrollWidth; // последние месяцы справа
  }

  // ---- общие части ----
  const short = (minor, currency = book.currency) => formatShort(minor, currency);
  const range = () => dataRange(items, finishedImports(context.imports, context.events));
  function cardOf(title, ...nodes) {
    const card = make('article', 'card');
    const head = make('div', 'section-head');
    head.append(make('h2', null, title));
    card.append(head, ...nodes);
    return card;
  }
  function notice(title, text, action = null) {
    const box = make('div', `notice${action ? ' banner' : ''}`);
    const words = make('div');
    if (title) words.append(make('b', null, title));
    words.append(make('p', null, text));
    box.append(words, ...(action ? [action] : []));
    return box;
  }
  function operationsLink(className, wanted) {
    const link = make('a', className);
    link.setAttribute('href', '#operations');
    link.addEventListener('click', () => openOperations({ accounts: [...accounts], type: 'Expense', ...wanted }));
    return link;
  }

  // ---- «Месяц» ----
  function stepper() {
    const place = book.months.indexOf(month);
    const box = make('div', 'stepper');
    const step = (label, text, shift) => {
      const node = button('round', text, () => {
        month = book.months[place + shift];
        render();
        // Экран перерисован: фокус остаётся на той же стрелке, на краю списка — на другой.
        const [back, next] = body.querySelectorAll?.('.stepper .round') ?? [];
        const same = shift < 0 ? back : next;
        (same?.disabled ? (shift < 0 ? next : back) : same)?.focus?.({ preventScroll: true });
      });
      node.setAttribute('aria-label', label);
      node.disabled = !book.months[place + shift];
      return node;
    };
    const title = make('b', null, monthTitle(month));
    title.setAttribute('aria-live', 'polite');
    box.append(step('Предыдущий месяц', '‹', -1), title, step('Следующий месяц', '›', 1));
    return box;
  }

  function monthView() {
    const data = book.month(month);
    const until = book.partialUntil(month, range());
    const general = (minor) => short(minor, 'KZT');
    const tile = (label, value, note = '', className = '') => {
      const box = make('div');
      box.append(make('small', null, label), make('b', className, value), ...(note ? [make('small', 'delta', note)] : []));
      return box;
    };
    const left = data.plan - data.fact;
    const stats = make('div', 'stats budget-stats');
    stats.append(
      tile('План', data.plan ? general(data.plan) : 'Плана нет', data.plan ? (book.isFiltered ? 'все счета' : '') : 'нужен общий лимит'),
      tile('Факт', general(data.fact), data.plan ? `${Math.round((data.fact / data.plan) * 100)}% плана` : 'все расходы'),
      !data.plan ? tile('Осталось', DASH, 'нужен план') : left < 0 ? tile('Превышение', general(-left), '', 'is-negative') : tile('Осталось', general(left), '', 'is-credit'),
    );
    const openLimit = (item) => {
      const node = form.row(item, () => form.open({ budget: item.budget, returnFocus: () => openers.get(item.budget.id) ?? add }));
      openers.set(item.budget.id, node);
      return node;
    };
    const nodes = [stepper()];
    if (until) nodes.push(make('p', 'muted budget-until', `Месяц неполный: данные до ${dayText(until)}.`));
    nodes.push(stats);
    if (book.isFiltered) {
      const names = [...accounts].map((key) => book.accounts.find((entry) => entry.key === key)?.label ?? '').filter(Boolean).join(', ');
      nodes.push(notice(`Показаны расходы: ${names}`, 'Общие лимиты относятся ко всем счетам, поэтому итог выше посчитан по всем счетам.'));
    }
    if (data.copy.length) {
      nodes.push(notice('', `В плане на ${monthTitle(data.before).toLowerCase()} есть лимиты, которых здесь нет: ${data.copy.length}.`, button('secondary', 'Скопировать план', () => form.copy(data.copy))));
    }
    if (data.byAccount.length) {
      nodes.push(cardOf('Лимиты по счетам', ...data.byAccount.map(openLimit), make('p', 'muted tiny budget-foot', 'Эти лимиты действуют внутри общих и в итог второй раз не входят.')));
    }
    const others = data.others.map((other) => short(other.expense, other.currency)).join(', ');
    nodes.push(cardOf(
      'Лимиты месяца',
      ...(data.general.length ? data.general.map(openLimit) : [make('p', 'muted', 'На этот месяц общих лимитов нет.')]),
      ...(others ? [make('p', 'muted tiny budget-foot', `Отдельно потрачено ${others}: общие лимиты считают только тенге. Для других валют задайте лимит по счёту.`)] : []),
    ));
    if (data.unplanned.length) nodes.push(cardOf(book.isFiltered ? 'Расходы без лимита' : 'Расходы без общего лимита', ...data.unplanned.map(unplannedRow)));
    return nodes;
  }

  function unplannedRow(item) {
    const isNone = item.categoryId === NO_CATEGORY;
    const node = isNone
      ? operationsLink('budget-row', { month, category: NO_CATEGORY })
      : button('budget-row', undefined, () => form.open({ categoryId: item.categoryId, month, accountId: onlyAccount(), returnFocus: () => add }));
    const head = make('span', 'budget-head');
    const name = make('span', 'budget-name');
    name.append(edit.tag(item.look));
    const sum = make('span', 'budget-sum');
    sum.append(make('b', null, short(item.fact, item.currency)));
    head.append(name, sum);
    const note = make('span', 'budget-note');
    note.append(make('small', null, isNone ? 'Откройте операции и выберите категории' : 'Нажмите, чтобы задать лимит'));
    node.append(head, note);
    return node;
  }
  /** Если выбран один счёт, новый лимит предлагается для него. */
  const onlyAccount = () => (accounts.size === 1 ? book.accounts.find((entry) => accounts.has(entry.key))?.accountId ?? '' : '');

  // ---- «По месяцам» ----
  function openMonth(id) {
    month = id;
    view = 'month';
    render();
    tabNodes[0].focus?.({ preventScroll: true });
    windowRef?.scrollTo?.(0, 0);
  }
  const planText = (item) => (item.hasPlan ? `план ${short(item.plan)}` : item.general ? `общий ${short(item.general, 'KZT')}` : 'плана нет');

  function monthsView() {
    const data = book.byMonth();
    const until = range().to;
    const last = data.find((item) => book.partialUntil(item.month, { to: until }));
    const manyYears = new Set(data.map((item) => item.month.slice(0, 4))).size > 1;
    const nameOf = (id) => `${monthShort(id)}${manyYears ? ` ${id.slice(2, 4)}` : ''}`;
    const largest = Math.max(1, ...data.flatMap((item) => [item.plan, item.fact]));
    const legend = make('div', 'month-legend');
    for (const [tone, text] of [['tone-plan', 'План'], ['tone-accent', 'Факт'], ['tone-bad', 'Факт выше плана']]) {
      const entry = make('span');
      entry.append(make('i', `dot ${tone}`), text);
      legend.append(entry);
    }
    const bar = (minor, tone, name) => {
      const isOver = tone === 'tone-bad';
      const value = make('span', 'month-bar');
      const label = make('span', isOver ? 'is-bad' : '', `${isOver ? '▲ ' : ''}${short(minor)}`);
      label.setAttribute('aria-label', `${name} ${short(minor)}${isOver ? ', больше плана' : ''}`);
      value.append(barOf(svg, minor / largest, tone), label);
      return value;
    };
    const list = make('div', 'month-list');
    list.append(...data.map((item) => {
      const line = button('month-row', undefined, () => openMonth(item.month));
      const isOver = item.hasPlan && item.fact > item.plan;
      const bars = make('span', 'month-bars');
      bars.append(item.hasPlan ? bar(item.plan, 'tone-plan', 'план') : make('small', null, 'плана нет'), bar(item.fact, isOver ? 'tone-bad' : 'tone-accent', 'факт'));
      const title = make('span', 'month-name', nameOf(item.month));
      title.setAttribute('aria-label', monthTitle(item.month));
      line.append(title, bars);
      return line;
    }));
    const partial = last ? ` ${monthTitle(last.month)} неполный: данные до ${dayText(until)}.` : '';
    const rule = book.isFiltered ? 'При выборе счетов план — только лимиты этих счетов.' : 'Факт — по категориям с лимитом; где плана нет, показаны все расходы.';
    const chart = cardOf('План и факт', legend, list, make('p', 'muted tiny budget-foot', `${rule}${partial} Нажмите на месяц, чтобы открыть его.`));
    const ids = book.categoryIds();
    const details = cardOf('По категориям', ...(ids.length ? [byPhone(ids, data), byTable(ids, data, nameOf)] : [make('p', 'muted', 'Расходов и лимитов по категориям нет.')]));
    return [chart, details];
  }

  const factLink = (className, item) => operationsLink(className, { accounts: item.accounts, month: item.month, category: item.category });
  function factRow(item) {
    const link = factLink('budget-fact', item);
    const name = make('span');
    name.append(make('span', null, monthTitle(item.month)), make('small', null, planText(item)));
    const sum = make('span', 'budget-sum');
    sum.append(make('b', null, short(item.fact)));
    if (item.hasPlan) sum.append(make('small', item.isOver ? 'is-bad' : '', item.isOver ? `больше на ${short(item.fact - item.plan)}` : `осталось ${short(item.plan - item.fact)}`));
    link.append(name, sum);
    return link;
  }
  const history = (id, data) => [...data].reverse().map((item) => factRow(book.cellOf(item.month, id)));

  /** Телефон: одна категория по месяцам. */
  function byPhone(ids, data) {
    if (!ids.includes(category)) [category] = ids;
    const box = make('div', 'budget-phone');
    const select = make('select', 'field');
    select.setAttribute('aria-label', 'Категория');
    select.append(...ids.map((id) => {
      const option = make('option', null, lookOf(context.categories, id).text);
      option.value = id;
      return option;
    }));
    select.value = category;
    const list = make('div');
    const draw = () => list.replaceChildren(...history(category, data));
    select.addEventListener('change', () => { category = select.value; draw(); });
    draw();
    box.append(select, list);
    return box;
  }

  /** Шире телефона: категории строками, месяцы столбцами. */
  function byTable(ids, data, nameOf) {
    const table = make('table');
    const head = make('tr');
    head.append(make('th', null, 'Категория'), ...data.map((item) => {
      const node = make('th');
      const open = button('cell-button', nameOf(item.month), () => openMonth(item.month));
      open.setAttribute('aria-label', `Открыть ${monthTitle(item.month)}`);
      node.append(open);
      return node;
    }));
    const lines = ids.map((id) => {
      const look = lookOf(context.categories, id);
      const line = make('tr');
      const first = make('th');
      first.setAttribute('scope', 'row');
      const open = button('cell-button', undefined, () => dialogs.open({ title: `${look.text}: план и факт`, body: history(id, data), returnFocus: () => open }));
      open.setAttribute('aria-haspopup', 'dialog');
      open.append(edit.tag(look));
      first.append(open);
      line.append(first, ...data.map(({ month: at }) => {
        const item = book.cellOf(at, id);
        const node = make('td');
        const link = factLink('cell-button', item);
        link.setAttribute('aria-label', `${look.text}, ${monthTitle(at)}: факт ${short(item.fact)}, ${planText(item)}${item.isOver ? ', больше плана' : ''}`);
        link.append(make('span', item.isOver ? 'is-bad' : '', `${item.isOver ? '▲ ' : ''}${short(item.fact)}`), make('small', null, planText(item)));
        node.append(link);
        return node;
      }));
      return line;
    });
    const thead = make('thead');
    thead.append(head);
    const tbody = make('tbody');
    tbody.append(...lines);
    table.append(thead, tbody);
    const wrap = make('div', 'table-wrap budget-table');
    wrap.append(table);
    const box = make('div', 'budget-wide');
    box.append(wrap, make('p', 'muted tiny budget-foot', 'Сверху факт, под ним план. ▲ — больше плана. Нажмите на месяц, категорию или сумму.'));
    return box;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    dialogs.destroy();
    add.remove();
    section.remove();
  }

  reload();
  return Object.freeze({
    reload, destroy,
    show({ month: wanted = null, accounts: keys = [] } = {}) {
      accounts.clear();
      for (const key of keys) accounts.add(key);
      if (wanted) month = wanted;
      view = 'month';
      render();
    },
  });
}
