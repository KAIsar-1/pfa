/**
 * QUEUE-19 (W62): окно «Остаток по дням» — с «Главной» (все счета) и из карточки счёта (один).
 * Только показывает: таблица не меняется. Неизвестные дни не дорисовываются, причина написана под графиком.
 */
import { finishedImports } from './accounts-model.js';
import { accountBalanceDays, balanceAt, movesOf, shiftDay, totalBalanceDays } from './balance-days.js';
import { createWidthWatch, lineChart } from './charts.js';
import { dataRange, dayName, dayText, homeMonths, monthShort, periodDays, periodTitle } from './home-model.js';
import { DASH, categoryView, formatShort, formatSigned } from './operations-model.js';

const LIST_LIMIT = 60;
const signedShort = (minor, currency) => `${minor > 0 ? '+' : ''}${formatShort(minor, currency)}`;

/**
 * @param {Object} deps
 * @param {Object[]} deps.views  счета (accountViews), остаток которых показать
 * @param {string} [deps.month]  с какого периода начать; '' — весь
 */
export function openBalanceDays({ dialogs, documentRef, windowRef, title, views, items, context, labels, month = '', returnFocus }) {
  const { make, button } = dialogs;
  const statements = finishedImports(context.imports, context.events);
  const range = dataRange(items, statements);
  const months = homeMonths(items);
  const series = new Map(views.map((view) => [view.key, accountBalanceDays(view, items, { statements, events: context.events })]));
  const isKnown = (view) => view.balance.minor !== null && series.get(view.key).days.size > 0;
  const currencies = [...new Set(views.filter(isKnown).map((view) => view.currency))].sort((a, b) => Number(b === 'KZT') - Number(a === 'KZT'));
  let currency = currencies[0] ?? null;
  let period = months.includes(month) ? month : '';
  let chosen = ''; // ключ одного счёта; '' — все вместе
  let limit = LIST_LIMIT;
  const watch = createWidthWatch(windowRef);
  const box = make('div', 'balance-days');
  const view = dialogs.open({ title, kind: 'side', body: box, returnFocus, onClose: () => watch.clear() });

  const fill = (node, options, value) => {
    node.replaceChildren(...options.map(([key, text]) => { const option = make('option', null, text); option.value = key; return option; }));
    node.value = value;
  };
  const select = make('select', 'field');
  select.setAttribute('aria-label', 'Период остатка');
  fill(select, ['', ...months].map((key) => [key, periodTitle(key, range)]), period);
  select.addEventListener('change', () => { period = select.value; limit = LIST_LIMIT; render(); });
  const accountSelect = make('select', 'field');
  accountSelect.setAttribute('aria-label', 'Счёт');
  accountSelect.addEventListener('change', () => { chosen = accountSelect.value; limit = LIST_LIMIT; render(); });
  const inCurrency = () => views.filter((entry) => entry.currency === currency && isKnown(entry));
  const tabs = make('div', 'tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Валюта');
  const tabButtons = currencies.map((code) => button('tab', code, () => { currency = code; chosen = ''; limit = LIST_LIMIT; render(); }));
  tabs.append(...tabButtons);
  const content = make('div');
  const bar = make('div', 'balance-bar');
  bar.append(select, accountSelect);
  box.append(bar, ...(currencies.length > 1 ? [tabs] : []), content);
  render();
  return view;

  function notes(own, days, points) {
    const list = [];
    const first = days[0];
    const last = days.at(-1);
    const several = own.length > 1;
    const start = own.map((entry) => ({ entry, from: series.get(entry.key).from })).sort((a, b) => (a.from < b.from ? 1 : -1))[0];
    const name = (entry) => `«${entry.label}»`;
    if (start.from > first) {
      list.push(several ? `Общий остаток известен с ${dayText(start.from)}: раньше нет данных по счёту ${name(start.entry)}. Другой счёт отдельно можно выбрать выше.`
        : start.entry.isCash ? `Остаток считается с ${dayText(start.from)} — с даты остатка на начало.` : `Раньше ${dayText(start.from)} нет выписок с остатком.`);
    }
    for (const entry of own) {
      const own = series.get(entry.key);
      const prefix = several ? `${entry.label}: ` : '';
      const upper = (text) => (prefix ? prefix + text : text[0].toLocaleUpperCase('ru') + text.slice(1));
      if (!entry.isCash && own.to < last) list.push(upper(`выписка до ${dayText(own.to)}, дальше последний известный остаток.`));
      for (const gap of own.gaps) if (gap.to >= first && gap.from <= last) list.push(upper(`нет выписки за ${gap.from === gap.to ? dayText(gap.from) : `${dayText(gap.from)} – ${dayText(gap.to)}`}.`));
      for (const { day, minor } of own.mismatches) if (day >= first && day <= last) list.push(upper(`остаток на ${dayText(day)} не сошёлся с операциями после него на ${formatShort(Math.abs(minor), entry.currency)}. Возможно, загружены не все операции.`));
      if (own.doubtful && points.some((point) => point.minor !== null)) list.push(upper('в выписке были непрочитанные строки, поэтому остаток внутри периода может быть неточным.'));
    }
    const unknown = chosen ? [] : views.filter((entry) => !isKnown(entry));
    if (unknown.length) list.push(`Без счетов, остаток которых неизвестен: ${unknown.map((entry) => entry.label).join(', ')}.`);
    return list.map((text) => make('p', 'muted tiny balance-note', text));
  }

  function render() {
    watch.clear();
    tabButtons.forEach((node, index) => {
      node.className = `tab${currencies[index] === currency ? ' is-on' : ''}`;
      node.setAttribute('aria-pressed', String(currencies[index] === currency));
    });
    if (!currency) { accountSelect.hidden = true; content.replaceChildren(make('p', 'muted', 'Остаток неизвестен: ни в одной загруженной выписке его нет.')); return; }
    const all = inCurrency();
    fill(accountSelect, [['', 'Все счета'], ...all.map((entry) => [entry.key, entry.label])], chosen);
    accountSelect.hidden = all.length < 2;
    const own = chosen ? all.filter((entry) => entry.key === chosen) : all;
    const list = own.map((entry) => series.get(entry.key));
    const days = periodDays(period, range);
    // День перед периодом нужен, чтобы посчитать изменение первого дня.
    const [before, ...points] = totalBalanceDays(list, [shiftDay(days[0], -1), ...days]);
    const changeOf = (index) => { const from = index ? points[index - 1].minor : before.minor; return from === null || points[index].minor === null ? null : points[index].minor - from; };
    const known = points.filter((point) => point.minor !== null);
    if (!known.length) {
      content.replaceChildren(make('p', 'muted', 'За этот период остаток неизвестен.'), ...notes(own, days, points));
      return;
    }
    const end = known.at(-1);
    const diff = end.minor - (before.minor ?? known[0].minor);
    const text = (minor) => formatShort(minor, currency);
    const details = make('div', 'day-operations');
    const chart = lineChart({
      documentRef, make, points, label: title, zero: false, idle: 'Нажмите на день в графике или в списке.',
      read: (point) => (point.minor === null ? 'Неизвестно' : text(point.minor)), dayLabel: (day) => dayName(day, !period), monthLabel: monthShort,
      onDay: (point) => { details.replaceChildren(...(point ? dayOperations(own, point.day) : [])); },
    });
    const summary = make('p', 'muted balance-summary');
    summary.append(`на ${dayText(end.day)} · за период `, make('span', diff > 0 ? 'is-credit' : '', signedShort(diff, currency)));
    const broken = new Set(list.flatMap((entry) => entry.mismatches.map(({ day }) => shiftDay(day, 1))));
    const rows = points.map((point, index) => ({ ...point, change: changeOf(index) })).filter((point) => point.minor !== null && (period || point.change !== 0)).reverse();
    const listBox = make('div', 'day-list');
    const fillDays = () => {
      listBox.replaceChildren(...rows.slice(0, limit).map((point) => {
        const row = button('opc day-row', undefined, () => { chart.pick(point.day); select.scrollIntoView?.({ block: 'start' }); });
        const left = make('span', 'op-text');
        left.append(make('span', 'operation-desc', dayName(point.day, !period)), make('span', 'op-note', point.change === null ? 'первый известный день' : point.change ? `${signedShort(point.change, currency)}${broken.has(point.day) ? ' · расхождение с выпиской' : ''}` : 'без изменений'));
        row.append(left, make('span', 'operation-amount', text(point.minor)));
        return row;
      }));
      if (rows.length > limit) listBox.append(button('secondary is-full', `Показать ещё (осталось ${rows.length - limit})`, () => { const next = limit; limit += LIST_LIMIT; fillDays(); listBox.children[next]?.focus?.(); }));
    };
    fillDays();
    content.replaceChildren(make('div', 'ed-amount', text(end.minor)), summary, chart.node, details, ...notes(own, days, points), make('h3', null, period ? 'По дням' : 'Дни с движением денег'), listBox);
    watch.watch(chart.box, chart.draw);
  }

  function dayOperations(own, day) {
    const list = own.flatMap((entry) => movesOf(entry, items, context.events).filter((item) => item.values.Date === day && balanceAt(series.get(entry.key), day) !== null));
    if (!list.length) return [make('p', 'muted tiny', 'В этот день операций не было.')];
    return list.map((item) => {
      const row = make('div', 'opc');
      const left = make('span', 'op-text');
      left.append(make('span', 'operation-desc', item.description), make('span', 'op-note', [categoryView(item, context.categories).text, own.length > 1 ? labels.get(item.accountKey) ?? DASH : '', item.archived ? 'исключена из расходов' : ''].filter(Boolean).join(' · ')));
      row.append(left, make('span', `operation-amount is-${item.amount.kind}`, formatSigned(item.signed, item.currency)));
      return row;
    });
  }
}
