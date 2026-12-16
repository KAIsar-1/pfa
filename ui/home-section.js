/**
 * QUEUE-19 (W61): «Главная» — «Обзор», «Движение», «Расходы». На телефоне части листаются вбок, шире — идут подряд.
 *
 * mountHomeSection({ root, documentRef, loadTransactions, editor, onChanged, openOperations, reviewCount }) -> { reload, setReview, destroy }
 *   openOperations({ accounts, month, type, category }) — вызывается перед переходом по ссылке в «Операции»;
 *   openBudgets({ month, accounts }) — то же перед переходом в «Бюджеты»;
 *   setReview(число | null) — сколько карточек ждут в «Требуют проверки».
 * Сети и входа модуль не знает. Весь текст выводится через textContent.
 */
import { createAccountFilter } from './account-filter.js';
import { openBalanceDays } from './balance-dialog.js';
import { createBudgetForm } from './budget-form.js';
import { budgetBook } from './budgets-model.js';
import { todayOf } from './cash-form.js';
import { barOf, createSvg, createWidthWatch, donutChart, flowChart, lineChart } from './charts.js';
import { createDialogs } from './dialogs.js';
import { categoryRows, changeText, dayName, dayText, donutSlices, flowOf, homeData, monthShort, otherText, periodTitle, shareText } from './home-model.js';
import { createOperationEditor } from './operation-editor.js';
import { DASH, accountLabels, categoryView, formatPlain, formatShort, hiddenAccounts, mergeRows, monthTitle, toItem } from './operations-model.js';

const PHONE = '(max-width: 600px)';
const PARTS = ['Обзор', 'Движение', 'Расходы'];
const EDGE_LIMIT = 4;
const CHARTS = [['flow', 'Схема'], ['donut', 'Круг'], ['days', 'По дням'], ['months', 'По месяцам']];
const cell = (value) => (value == null ? '' : String(value));

export function mountHomeSection({ root, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadTransactions, editor, onChanged = () => {}, openOperations = () => {}, openBudgets = () => {}, reviewCount = null } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadTransactions !== 'function' || !editor) throw new TypeError('loadTransactions и editor обязательны.');
  const section = documentRef.createElement('section');
  section.className = 'operations-section home-section';
  section.setAttribute('aria-label', 'Главная');
  const dialogs = createDialogs({ host: section, documentRef, windowRef });
  const { make, button } = dialogs;
  const svg = createSvg(documentRef);
  const watch = createWidthWatch(windowRef);
  const phone = windowRef?.matchMedia?.(PHONE) ?? null;

  let generation = 0;
  let destroyed = false;
  let loading = false;
  let items = [];
  let context = null;      // { categories, events, imports, accounts }
  let budgets = null;      // строки листа Budgets; null — не прочитались
  let data = null;         // homeData для выбранного периода и счетов
  let labels = new Map();
  let month = null;        // null — ещё не выбирали: последний месяц с операциями
  let part = 0;            // какая часть открыта на телефоне
  let chart = 'flow';      // какой график открыт на телефоне
  let total = reviewCount;
  let scroller = null;
  let partTabs = [];
  let balanceButton = null;
  const accounts = new Set();
  const openers = new Map(); // id операции -> кнопка
  let budgetButtons = new Map(); // id лимита -> кнопка

  const toolbar = make('div', 'toolbar');
  toolbar.hidden = true;
  const monthSelect = make('select', 'field');
  monthSelect.setAttribute('aria-label', 'Период');
  monthSelect.addEventListener('change', () => { month = monthSelect.value; render(); });
  const filter = createAccountFilter({ dialogs, accounts, onChange: () => render() });
  toolbar.append(monthSelect, filter.node);
  const reviewHost = make('div', 'slot');
  const body = make('div');
  section.append(toolbar, body);
  root.replaceChildren(section);

  const edit = createOperationEditor({
    dialogs, editor, onApplied, focusItem: (id) => openers.get(id)?.focus?.({ preventScroll: true }),
    state: () => ({ items, labels, categories: context?.categories ?? [], events: context?.events ?? [], imports: context?.imports ?? [], accounts: context?.accounts ?? [] }),
    onStale: () => { reload(); },
    onCategories(rows) { if (context) { context.categories = rows; render(); } },
  });

  // ---- данные ----
  function reload() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    loading = true;
    section.setAttribute('aria-busy', 'true');
    if (!context) showState('st', 'status', 'Загрузка…', 'Читаем данные из Google Таблицы.');
    return run(generation);
  }
  async function run(id) {
    let loaded = null;
    try {
      // Ошибка в листе Budgets не закрывает «Главную»: без лимитов остаётся только их карточка.
      const limits = editor.loadBudgets ? editor.loadBudgets().catch(() => null) : null;
      const [sheet, extra, rows] = await Promise.all([loadTransactions(), editor.load(), limits]);
      if (Array.isArray(sheet?.rows) && extra) loaded = { rows: sheet.rows, extra, budgets: rows };
    } catch { /* сообщение ниже */ }
    if (destroyed || id !== generation) return;
    loading = false;
    section.setAttribute('aria-busy', 'false');
    if (!loaded) {
      if (context) { dialogs.toast('Не удалось обновить «Главную». На экране то, что загрузилось раньше.', { error: true, action: { label: 'Повторить', run: reload } }); return; }
      showState('st err', 'alert', 'Не удалось загрузить данные', 'Проверьте подключение к Google Таблицам и повторите попытку.', button('secondary', 'Повторить', () => { reload(); }));
      return;
    }
    context = loaded.extra;
    budgets = loaded.budgets;
    const cancelled = new Set(context.imports.filter((row) => row.ImportStatus === 'Cancelled').map((row) => cell(row.ImportID)));
    items = loaded.rows.map(toItem).filter((item) => !item.archived || !cancelled.has(cell(item.values.ImportID)));
    render();
  }
  /** Правка записана: экран пересчитывается без чтения таблицы. */
  function onApplied(result) {
    onChanged(result);
    if (destroyed || !context) return;
    const known = new Set(context.events.map((event) => event.ChangeID));
    context.events.push(...result.events.filter((event) => !known.has(event.ChangeID)));
    if (result.accounts) context.accounts = result.accounts;
    if (result.budgets) budgets = result.budgets;
    items = mergeRows(items, result.transactions);
    render();
    if (loading) reload(); // таблица перечитывалась во время записи и могла отдать прежние строки
  }

  // ---- каркас экрана ----
  function showState(className, role, title, text, action = null) {
    watch.clear();
    toolbar.hidden = true;
    scroller = null;
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title), make('p', null, text));
    if (action) { const row = make('div', 'btns'); row.append(action); box.append(row); }
    body.replaceChildren(box);
  }

  function render() {
    if (!context) return;
    labels = accountLabels(items, context.accounts, { imports: context.imports });
    const hidden = hiddenAccounts(context.accounts);
    filter.drop(labels, hidden);
    data = homeData(items, context, { month: month ?? '', accounts });
    if (month === null || (month && !data.months.includes(month))) {
      month = data.months[0] ?? '';
      data = homeData(items, context, { month, accounts });
    }
    if (!data.hasData) {
      const link = make('a', 'btn primary', 'Загрузить выписку');
      link.setAttribute('href', '#import');
      showState('st', 'status', 'Здесь появятся ваши деньги', 'Загрузите первую выписку: приложение покажет остаток, доходы и расходы. Пока таблица пустая.', link);
      return;
    }
    watch.clear();
    openers.clear();
    renderToolbar(hidden);
    const pages = [overview(), movement(), spending()].map((nodes, index) => {
      const page = make('section', 'dash');
      page.setAttribute('aria-label', PARTS[index]);
      page.append(make('h2', 'dash-title', PARTS[index]), ...nodes);
      return page;
    });
    const tabs = make('div', 'tabs dash-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Часть «Главной»');
    partTabs = PARTS.map((name, index) => button('tab', name, () => goTo(index)));
    tabs.append(...partTabs);
    scroller = make('div', 'dashes');
    scroller.append(...pages);
    scroller.addEventListener('scroll', onSwipe, { passive: true });
    body.replaceChildren(tabs, scroller);
    for (const page of pages) watch.watch(page, fitHeight);
    if (phone?.matches) scroller.scrollLeft = part * scroller.clientWidth;
    markPart();
  }

  function renderToolbar(hidden) {
    toolbar.hidden = false;
    monthSelect.replaceChildren(...['', ...data.months].map((key) => {
      const option = make('option', null, periodTitle(key, data.range));
      option.value = key;
      return option;
    }));
    monthSelect.value = month;
    filter.update(labels, hidden);
  }

  // ---- телефон: части листаются ----
  let target = null; // куда едем по нажатию на вкладку: промежуточные части не отмечаются
  function onSwipe() {
    if (!phone?.matches || !scroller?.clientWidth) return;
    const index = Math.round(scroller.scrollLeft / scroller.clientWidth);
    if (target !== null && index !== target) return;
    target = null;
    if (index === part || index < 0 || index >= PARTS.length) return;
    part = index;
    markPart();
  }
  function goTo(index) {
    part = index;
    target = index;
    markPart();
    const calm = windowRef?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    scroller?.scrollTo?.({ left: index * scroller.clientWidth, behavior: calm ? 'auto' : 'smooth' });
  }
  function markPart() {
    partTabs.forEach((node, index) => {
      node.className = `tab${index === part ? ' is-on' : ''}`;
      node.setAttribute('aria-pressed', String(index === part));
    });
    fitHeight();
  }
  /** Высота ленты — по открытой части, иначе под короткой остаётся пустое место от длинной. */
  function fitHeight() {
    if (!scroller?.style) return;
    scroller.style.height = phone?.matches ? `${scroller.children[part].offsetHeight}px` : '';
  }
  const onWidth = () => { if (scroller && phone.matches) scroller.scrollLeft = part * scroller.clientWidth; fitHeight(); };
  phone?.addEventListener?.('change', onWidth);

  // ---- общие части ----
  const money = (minor) => formatShort(minor, data.currency);
  const filterOf = (extra = {}) => ({ accounts: [...accounts], month, ...extra });
  function operationsLink(className, filter, text) {
    const link = make('a', className, text);
    link.setAttribute('href', '#operations');
    link.addEventListener('click', () => openOperations(filterOf(filter)));
    return link;
  }
  function cardOf(title, aside = null, className = '') {
    const card = make('article', `card${className ? ` ${className}` : ''}`);
    const head = make('div', 'section-head');
    head.append(make('h2', null, title), ...(aside ? [aside] : []));
    card.append(head);
    return card;
  }
  const periodPill = () => make('span', 'pill', periodTitle(month, data.range));
  function details(summary, nodes) {
    const box = make('details', 'more-details');
    box.append(make('summary', null, summary), ...nodes);
    return box;
  }
  function operationRow(item) {
    const row = button('opc', undefined, () => edit.openCard(item));
    const text = make('span', 'op-text');
    const note = make('span', 'op-note');
    note.append(make('span', null, item.dateText), edit.tag(categoryView(item, context.categories)), make('span', null, labels.get(item.accountKey) ?? DASH));
    text.append(make('span', 'operation-desc', item.description), note);
    row.append(text, make('span', `operation-amount is-${item.amount ? item.amount.kind : 'missing'}`, item.amount ? item.amount.text : DASH));
    if (item.id && !openers.has(item.id)) openers.set(item.id, row);
    return row;
  }
  function operationList(list, empty) {
    const box = make('div', 'home-list');
    box.append(...(list.length ? list.map(operationRow) : [make('p', 'muted', empty)]));
    return box;
  }

  // ---- «Обзор» ----
  function overview() {
    const { totals, previous, balance } = data;
    const tile = (label, value, className, note) => {
      const box = make('div');
      box.append(make('small', null, label), make('b', className, value), ...(note ? [make('small', 'delta', note)] : []));
      return box;
    };
    const compare = (now, before) => { const text = previous ? changeText(now, before) : ''; return text ? `${text} ${previous.label}` : ''; };
    const stats = make('div', 'stats home-stats');
    balanceButton = button('stat-button', undefined, () => openBalanceDays({
      dialogs, documentRef, windowRef, title: 'Остаток по дням', views: data.balanceViews ?? data.views, items, context, labels, month, returnFocus: () => balanceButton,
    }));
    balanceButton.setAttribute('aria-haspopup', 'dialog');
    const note = [
      balance.minor === null ? 'остаток неизвестен' : balance.oldest ? `по выпискам, самая ранняя — до ${dayText(balance.oldest)}` : 'по записанным операциям',
      balance.minor !== null && balance.unknown ? `без счетов с неизвестным остатком: ${balance.unknown}` : '',
      balance.debt ? `долг по кредиткам ${money(balance.debt)} не входит` : '',
    ].filter(Boolean).join('; ');
    balanceButton.append(make('small', null, 'Остаток на счетах'), make('b', balance.minor < 0 ? 'is-negative' : '', balance.minor === null ? DASH : money(balance.minor)), make('small', 'delta', note), make('span', 'stat-more', 'По дням ›'));
    const isOver = totals.result < 0;
    const rate = totals.rate === null ? 'дохода за период нет' : isOver ? 'расходы больше дохода' : `${shareText(totals.result, totals.income) || '0%'} дохода`;
    stats.append(
      balanceButton,
      tile('Доходы', `${totals.income ? '+' : ''}${money(totals.income)}`, totals.income ? 'is-credit' : '', compare(totals.income, previous?.income)),
      tile('Расходы', money(-totals.expense), '', compare(totals.expense, previous?.expense)),
      tile(isOver ? 'Перерасход' : 'Осталось от дохода', money(Math.abs(totals.result)), isOver ? 'is-negative' : totals.result ? 'is-credit' : '', rate),
    );
    const last = cardOf('Последние операции', operationsLink('btn secondary', {}, 'Все операции'));
    last.append(operationList(data.recent, 'За этот период операций нет.'));
    renderReview();
    return [stats, ...data.others.map((other) => make('p', 'muted home-other', otherText(other))), reviewHost, last];
  }

  function renderReview() {
    if (!total) { reviewHost.replaceChildren(); return; }
    const box = make('div', 'notice warning banner');
    const text = make('div');
    text.append(make('b', null, `Требуют проверки: ${total}`), make('p', null, 'Ответьте на вопросы, и доходы с расходами станут точнее.'));
    const link = make('a', 'btn secondary', 'Проверить');
    link.setAttribute('href', '#review');
    box.append(text, link);
    reviewHost.replaceChildren(box);
  }

  // ---- «Движение» ----
  function movement() {
    const grid = make('div', 'grid two charts');
    const tabs = make('div', 'tabs chart-tabs');
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', 'Вид графика');
    const cards = { flow: flowCard(), donut: donutCard(), days: daysCard(), months: monthsCard() };
    const buttons = CHARTS.map(([key, name]) => button('tab', name, () => { chart = key; mark(); fitHeight(); }));
    const mark = () => CHARTS.forEach(([key], index) => {
      buttons[index].className = `tab${key === chart ? ' is-on' : ''}`;
      buttons[index].setAttribute('aria-pressed', String(key === chart));
      cards[key].className = `card chart-card${key === chart ? ' is-current' : ''}`;
    });
    tabs.append(...buttons);
    grid.append(...CHARTS.map(([key]) => cards[key]));
    mark();
    return [tabs, grid];
  }

  function flowCard() {
    const card = cardOf('Движение денег', periodPill());
    const flow = flowOf(data.totals, context.categories);
    if (!flow) { card.append(make('p', 'muted', 'Доходов и расходов за этот период нет.')); return card; }
    const read = make('p', 'line-read');
    const box = make('div', 'flow-box');
    const say = (info) => read.replaceChildren(...(info ? [make('b', null, money(info.minor)), make('span', 'muted', `${info.title}, ${shareText(info.minor, flow.total)}`)] : [make('span', 'muted', 'Толщина линии — сумма. Нажмите, чтобы увидеть число.')]));
    say(null);
    const labelOf = (id) => flow.nodes.find((node) => node.id === id).label;
    const table = make('table');
    const row = (tag, texts) => { const line = make('tr'); line.append(...texts.map((text) => make(tag, null, text))); return line; };
    const head = make('thead');
    head.append(row('th', ['Откуда', 'Куда', 'Сумма', 'Доля']));
    const rows = make('tbody');
    rows.append(...flow.links.map((link) => row('td', [labelOf(link.from), labelOf(link.to), money(link.minor), shareText(link.minor, flow.total)])));
    table.append(head, rows);
    const wrap = make('div', 'table-wrap');
    wrap.append(table);
    card.append(read, box, details('Показать таблицей', [wrap]));
    watch.watch(box, () => {
      if (!box.clientWidth) return;
      box.replaceChildren(flowChart({ documentRef, flow, width: box.clientWidth, label: 'Схема движения денег. Те же числа — в таблице под схемой.', text: money, onHover: say }));
    });
    return card;
  }

  function donutCard() {
    const card = cardOf('На что ушли деньги', periodPill());
    const categories = categoryRows(data.totals, context.categories);
    const slices = donutSlices(categories);
    if (!slices.length) { card.append(make('p', 'muted', 'Расходов за этот период нет.')); return card; }
    const rows = [];
    const onHover = (index) => { donut.highlight(index); rows.forEach((row, place) => { row.className = `legend-row${place === index ? ' is-on' : ''}`; }); };
    const donut = donutChart({
      documentRef, slices, onHover, label: 'Круговой график расходов по категориям. Те же числа — в списке рядом.',
      center: (index) => (index === null ? [money(categories.whole), 'всего'] : [money(slices[index].minor), slices[index].share]),
    });
    slices.forEach((slice, index) => {
      const row = slice.id ? operationsLink('legend-row', { type: 'Expense', category: slice.id }) : make('div', 'legend-row');
      const dot = make('i', `dot tone-${slice.tone}`);
      const name = make('span', 'legend-name', slice.label);
      if (slice.note) name.append(make('small', null, slice.note));
      row.append(dot, name, make('b', null, money(slice.minor)), make('small', 'legend-share', slice.share));
      row.addEventListener('pointerenter', () => onHover(index));
      row.addEventListener('pointerleave', () => onHover(null));
      row.addEventListener('focus', () => onHover(index));
      row.addEventListener('blur', () => onHover(null));
      rows.push(row);
    });
    const legend = make('div', 'legend-list');
    legend.append(...rows);
    const wrap = make('div', 'donut-wrap');
    wrap.append(donut.node, legend);
    card.append(wrap, ...returnedNote(categories));
    return card;
  }
  /** Категории, где возвратов больше, чем трат: в круг их не нарисовать, но итог расходов они уменьшили. */
  const returnedNote = ({ returned }) => (returned.length ? [make('p', 'muted tiny', `Вернулось больше, чем потрачено: ${returned.map((row) => `${row.look.text} ${money(row.minor)}`).join(', ')}. Это уже вычтено из общих расходов.`)] : []);

  function daysCard() {
    const card = cardOf('Расходы по дням', periodPill());
    const points = data.spending;
    const spent = points.filter((point) => point.minor !== 0);
    if (!spent.length) { card.append(make('p', 'muted', 'Расходов за этот период нет.')); return card; }
    const list = make('div', 'day-operations');
    const isLong = month === '';
    const line = lineChart({
      documentRef, make, points, label: 'Расходы по дням', idle: 'Нажмите на график, чтобы увидеть день.',
      read: (point) => (point.minor < 0 ? `Вернулось ${money(-point.minor)}` : `Ушло ${money(point.minor)}`), dayLabel: (day) => dayName(day, isLong), monthLabel: monthShort,
      onDay: (point) => { list.replaceChildren(...(point ? data.spendingOn(point.day).map(operationRow) : [])); fitHeight(); },
    });
    const most = points.reduce((max, point) => (point.minor > max.minor ? point : max));
    const facts = make('div', 'two-numbers');
    for (const [label, value, note] of [['В среднем за день', money(Math.round(data.totals.expense / points.length)), ''], ['Больше всего', money(most.minor), dayName(most.day, isLong)]]) {
      const box = make('div');
      box.append(make('small', null, label), make('b', null, value), ...(note ? [make('small', null, note)] : []));
      facts.append(box);
    }
    const rows = [...spent].reverse().map((point) => {
      const row = make('div', 'kv');
      row.append(make('span', null, dayName(point.day, isLong)), make('b', point.minor < 0 ? 'is-credit' : '', money(point.minor)));
      return row;
    });
    card.append(line.node, list, facts, details('Показать списком', rows));
    watch.watch(line.box, line.draw);
    return card;
  }

  function monthsCard() {
    const card = cardOf('Доходы и расходы по месяцам');
    const legend = make('div', 'month-legend');
    for (const [tone, text] of [['accent', 'Доходы'], ['spent', 'Расходы']]) {
      const entry = make('span');
      entry.append(make('i', `dot tone-${tone}`), text);
      legend.append(entry);
    }
    const largest = Math.max(1, ...data.byMonth.flatMap((row) => [row.income, row.expense]));
    const manyYears = new Set(data.byMonth.map((row) => row.month.slice(0, 4))).size > 1;
    const rows = data.byMonth.map((row) => {
      const line = button(`month-row${row.month === month ? ' is-on' : ''}`, undefined, () => {
        month = row.month;
        render();
        body.querySelector?.('.month-row.is-on')?.focus?.({ preventScroll: true });
      });
      line.setAttribute('aria-pressed', String(row.month === month));
      const bars = make('span', 'month-bars');
      for (const [minor, tone, name] of [[row.income, 'accent', 'доходы'], [row.expense, 'spent', 'расходы']]) {
        const value = make('span', 'month-bar');
        const label = make('span', null, money(minor));
        label.setAttribute('aria-label', `${name} ${money(minor)}`);
        value.append(barOf(svg, minor / largest, `tone-${tone}`), label);
        bars.append(value);
      }
      const title = make('span', 'month-name', `${monthShort(row.month)}${manyYears ? ` ${row.month.slice(2, 4)}` : ''}`);
      title.setAttribute('aria-label', monthTitle(row.month));
      line.append(title, bars);
      return line;
    });
    const list = make('div', 'month-list');
    list.append(...rows);
    const partial = data.range.to && data.months[0] === data.range.to.slice(0, 7) && periodTitle(data.months[0], data.range) !== monthTitle(data.months[0]);
    card.append(legend, list, make('p', 'muted tiny', `${partial ? `${monthTitle(data.months[0])} неполный: данные до ${dayText(data.range.to)}. ` : ''}Нажмите на месяц, чтобы выбрать его.`));
    return card;
  }

  // ---- «Расходы» ----
  function spending() {
    const { previous } = data;
    const categories = categoryRows(data.totals, context.categories, previous);
    const card = cardOf('По категориям', previous ? make('span', 'muted tiny', `сравнение ${previous.label}`) : null);
    const largest = categories.rows[0]?.minor ?? 1;
    const rows = categories.rows.map((row) => {
      const link = operationsLink('category-row', { type: 'Expense', category: row.id });
      const name = make('span', 'category-name');
      name.append(edit.tag(row.look));
      const sum = make('span', 'category-sum');
      sum.append(make('b', null, money(row.minor)), make('small', null, [row.share, row.change].filter(Boolean).join(' · ')));
      link.append(name, barOf(svg, row.minor / largest, 'tone-accent'), sum);
      return link;
    });
    card.append(...(rows.length ? rows : [make('p', 'muted', 'Расходов за этот период нет.')]), ...returnedNote(categories));
    const biggest = cardOf('Крупнейшие траты');
    biggest.append(operationList(data.biggest, 'Расходов за этот период нет.'));
    const grid = make('div', 'grid two');
    grid.append(edgeCard(), biggest);
    return [card, grid];
  }

  // ---- «Бюджеты на пределе» ----
  const bookNow = () => budgetBook(items, context, budgets ?? [], { accounts, today: todayOf() });
  const limitForm = createBudgetForm({ dialogs, documentRef, edit, editor, book: bookNow, openOperations });
  function edgeCard() {
    const book = bookNow();
    const at = month || book.latest;
    const link = make('a', 'btn secondary', 'Все бюджеты');
    link.setAttribute('href', '#budgets');
    link.addEventListener('click', () => openBudgets({ month: at, accounts: [...accounts] }));
    const card = cardOf('Бюджеты на пределе', link);
    budgetButtons = new Map();
    if (!budgets) { card.append(make('p', 'muted', 'Лимиты не загрузились. Откройте «Бюджеты», чтобы увидеть причину.')); return card; }
    const rows = book.onEdge(at);
    for (const item of rows.slice(0, EDGE_LIMIT)) {
      const node = limitForm.row(item, () => limitForm.open({ budget: item.budget, returnFocus: () => budgetButtons.get(item.budget.id) ?? link }));
      budgetButtons.set(item.budget.id, node);
      card.append(node);
    }
    if (!rows.length) {
      const own = book.budgets.filter((item) => item.month === at);
      const filtered = 'У выбранных счетов нет лимитов на пределе. Общие лимиты по счетам не делятся.';
      card.append(make('p', 'muted', !own.length ? `Лимитов на ${monthTitle(at).toLowerCase()} нет.` : accounts.size ? filtered : 'Лимитов на пределе нет.'));
    } else if (rows.length > EDGE_LIMIT) card.append(make('p', 'muted tiny budget-foot', `Ещё на пределе: ${rows.length - EDGE_LIMIT}.`));
    if (!month && rows.length) card.append(make('p', 'muted tiny budget-foot', `За ${monthTitle(at).toLowerCase()}.`));
    return card;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    phone?.removeEventListener?.('change', onWidth);
    watch.clear();
    dialogs.destroy();
    section.remove();
  }

  reload();
  return Object.freeze({
    reload, destroy,
    setReview(next) { total = next; if (data && !destroyed) { renderReview(); fitHeight(); } },
  });
}
