/**
 * QUEUE-18 (W53, W55): экран «Счета» — остатки, доходы и расходы по счетам, название и видимость счёта.
 *
 * mountAccountsSection({ root, documentRef, loadTransactions, editor, onChanged, actionsRoot, openOperations }) -> { reload, destroy }
 *   editor — js/sheets-link.js; onChanged(result) — правка записана; actionsRoot — место для кнопки в заголовке страницы;
 *   openOperations({ accounts, … }) — вызывается перед переходом по ссылке «Операции».
 * Единственный экран, где видны скрытые счета. Сети и входа модуль не знает. Весь текст выводится через textContent.
 */
import { ACCOUNT_NAME_LIMIT } from '../js/accounts.js';
import { createDialogs } from './dialogs.js';
import { accountViews, balanceTotals, isNameTaken } from './accounts-model.js';
import { openBalanceDays } from './balance-dialog.js';
import { createBudgetForm } from './budget-form.js';
import { budgetBook } from './budgets-model.js';
import { todayOf } from './cash-form.js';
import { createOperationEditor } from './operation-editor.js';
import { DASH, accountLabels, formatPlain, formatSigned, mergeRows, monthTitle, monthsOf, parseDate, toItem } from './operations-model.js';

/**
 * Оформление карточки счёта по банку. Новый банк (вместе с его парсером) — одна строка: [класс, проверка названия банка]
 * и одно правило .acc.bank-<класс> в css/operations.css. Не подошёл ни один — обычная карточка (bank-other).
 */
export const BANK_STYLES = [
  ['kaspi', /^kaspi/i],
  ['freedom', /^freedom/i],
  ['halyk', /^halyk/i],
  ['homecredit', /^home\s*credit/i],
  ['forte', /^forte/i],
];

/** Класс оформления карточки: наличные — свой, банк — из BANK_STYLES, иначе обычный. */
export function cardStyle(view) {
  if (view.isCash) return 'cash';
  const style = BANK_STYLES.find(([, test]) => test.test(view.bank ?? ''))?.[0] ?? 'other';
  // У Freedom две карты: Deposit card (бирюзовая) и Super Card (чёрная). Какая — пишет парсер в ParserVersion
  // последней выписки; без неё — Super Card (пока поддержана только её выписка).
  // Депозит без выписок (16.12.2026) — в цветах своего банка; у Freedom — бирюзовая Deposit card.
  if (view.isDeposit) return style === 'freedom' ? 'freedom-deposit' : style;
  if (style === 'freedom') return /deposit/i.test(cell(view.lastImport?.ParserVersion)) ? 'freedom-deposit' : 'freedom-super';
  // У Home Credit кредитка Озен — свой вид. Парсер пишет «homecredit-credit/1.0» или «homecredit-debit/1.0»;
  // в «homecredit» уже есть «credit», поэтому проверка по «-credit/». Без выписки — обычная карточка.
  if (style === 'homecredit') return /-credit\//.test(cell(view.lastImport?.ParserVersion)) ? 'homecredit-ozen' : 'homecredit';
  return style;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Эмблема Mastercard для чёрной карточки Super Card: два круга и их пересечение. */
function mastercardMark(documentRef) {
  const create = typeof documentRef.createElementNS === 'function' ? (tag) => documentRef.createElementNS(SVG_NS, tag) : (tag) => documentRef.createElement(tag);
  const svg = create('svg');
  svg.setAttribute('class', 'acc-brand');
  svg.setAttribute('viewBox', '0 0 40 25');
  svg.setAttribute('width', '40');
  svg.setAttribute('height', '25');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of [
    ['circle', { cx: '12.5', cy: '12.5', r: '12.5', fill: '#EB001B' }],
    ['circle', { cx: '27.5', cy: '12.5', r: '12.5', fill: '#F79E1B' }],
    ['path', { d: 'M20 4.98a12.5 12.5 0 0 1 0 15.04a12.5 12.5 0 0 1 0-15.04Z', fill: '#FF5F00' }],
  ]) {
    const node = create(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  }
  return svg;
}

/**
 * Мультивалютная карта (вариант А, решение владельца 15.12.2026): счета одного банка в разных валютах
 * показываются одной карточкой — основной счёт (₸) крупно, остальные строками ниже, мельче.
 * Только для банков с мультивалютной картой (MULTI_CURRENCY_BANKS) и только если в банке ровно по одному
 * счёту на валюту; иначе каждый счёт — своя карточка, как раньше.
 */
export const MULTI_CURRENCY_BANKS = /^freedom/i;
export function groupMultiCurrency(views) {
  // Одна карта = счета, записанные из одного файла выписки (тот же FileHash последнего импорта).
  // Так у владельца Super Card и Deposit card — две разные карточки, хотя банк один.
  // Если у банка по одному счёту на валюту — это одна карта. Если тенговых счетов несколько (Super Card и
  // Deposit card), одна карта — счета, записанные из одного файла выписки (тот же FileHash последнего импорта).
  const perBank = new Map();
  for (const view of views) {
    if (view.isCash || !view.active || !MULTI_CURRENCY_BANKS.test(view.bank ?? '')) continue;
    perBank.set(view.bank, [...(perBank.get(view.bank) ?? []), view]);
  }
  const byBank = new Map();
  for (const [bank, list] of perBank) {
    if (new Set(list.map((v) => v.currency)).size === list.length) { byBank.set(bank, list); continue; }
    for (const view of list) {
      const group = `${bank}|${cell(view.lastImport?.FileHash) || view.key}`;
      byBank.set(group, [...(byBank.get(group) ?? []), view]);
    }
  }
  const extras = new Map(); // ключ основного счёта -> остальные счета банка
  const hidden = new Set();
  for (const list of byBank.values()) {
    if (list.length < 2 || new Set(list.map((v) => v.currency)).size !== list.length) continue;
    const [main, ...rest] = [...list].sort((a, b) => Number(b.currency === 'KZT') - Number(a.currency === 'KZT') || (a.currency < b.currency ? -1 : 1));
    extras.set(main.key, rest);
    for (const view of rest) hidden.add(view.key);
  }
  return { cards: views.filter((view) => !hidden.has(view.key)), extras };
}

const cell = (value) => (value == null ? '' : String(value));
const cleanText = (value) => cell(value).replace(/\s+/g, ' ').trim();

export function mountAccountsSection({ root, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadTransactions, editor, onChanged = () => {}, actionsRoot = null, openOperations = () => {} } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadTransactions !== 'function' || !editor) throw new TypeError('loadTransactions и editor обязательны.');
  const section = documentRef.createElement('section');
  section.className = 'operations-section accounts-section';
  section.setAttribute('aria-label', 'Счета');
  const dialogs = createDialogs({ host: section, documentRef, windowRef });
  const { make, button } = dialogs;

  let generation = 0;
  let destroyed = false;
  let loading = false;
  let items = [];
  let context = null;   // { categories, events, imports, accounts }
  let views = [];
  let month = null;     // null — ещё не выбирали: последний месяц с операциями
  const openers = new Map(); // ключ счёта -> кнопка, открывающая его карточку

  const body = make('div');
  section.append(body);
  root.replaceChildren(section);
  const addCash = button('secondary', '+ Наличные', () => edit.cash.createAccount({ returnFocus: () => openers.get(views.find((view) => view.isCash)?.key) ?? addCash }));
  addCash.setAttribute('aria-label', 'Добавить счёт «Наличные»');
  addCash.hidden = true;
  const addDeposit = button('secondary', '+ Депозит', () => edit.deposit.create({ returnFocus: () => addDeposit }));
  addDeposit.setAttribute('aria-label', 'Добавить депозит');
  actionsRoot?.replaceChildren(addCash, addDeposit);

  const edit = createOperationEditor({
    dialogs, editor, onApplied, focusItem: () => focusAccount(views.find((view) => view.isCash)?.key),
    state: () => ({ items, labels: accountLabels(items, context?.accounts, { imports: context?.imports }), categories: context?.categories ?? [], events: context?.events ?? [], imports: context?.imports ?? [], accounts: context?.accounts ?? [] }),
    onStale: () => { reload(); },
    onCategories(rows) { if (context) context.categories = rows; },
  });
  const focusAccount = (key) => openers.get(key)?.focus?.({ preventScroll: true });

  // ---- данные ----
  function reload() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    loading = true;
    section.setAttribute('aria-busy', 'true');
    if (!context) showState('st', 'status', 'Загрузка счетов…', 'Читаем данные из Google Таблицы.');
    return run(generation);
  }
  async function run(id) {
    let loaded = null;
    try {
      const [sheet, extra] = await Promise.all([loadTransactions(), editor.load()]);
      if (Array.isArray(sheet?.rows) && extra) loaded = { rows: sheet.rows, extra };
    } catch { /* сообщение ниже */ }
    if (destroyed || id !== generation) return;
    loading = false;
    section.setAttribute('aria-busy', 'false');
    if (!loaded) {
      if (context) { dialogs.toast('Не удалось обновить счета. На экране то, что загрузилось раньше.', { error: true, action: { label: 'Повторить', run: reload } }); return; }
      showState('st err', 'alert', 'Не удалось загрузить счета', 'Проверьте подключение к Google Таблицам и повторите попытку.', button('secondary', 'Повторить', () => { reload(); }));
      return;
    }
    context = loaded.extra;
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
    items = mergeRows(items, result.transactions);
    render();
    if (loading) reload(); // таблица перечитывалась во время записи и могла отдать прежние строки
  }

  // ---- экран ----
  function showState(className, role, title, text, action = null) {
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title), make('p', null, text));
    if (action) { const row = make('div', 'btns'); row.append(action); box.append(row); }
    body.replaceChildren(box);
  }

  function render() {
    openers.clear();
    const months = monthsOf(items);
    if (month === null || (month && !months.includes(month))) month = months[0] ?? '';
    views = accountViews(items, context, { month });
    addCash.hidden = views.some((view) => view.isCash && view.opening);
    if (!views.length) {
      showState('st', 'status', 'Счетов пока нет', 'Счёт банка появится сам после первой выписки: нажмите «Загрузить выписку» вверху. Наличные можно добавить сейчас кнопкой «+ Наличные».');
      return;
    }
    const list = make('div', 'acc-list');
    const { cards, extras } = groupMultiCurrency(views);
    list.append(...cards.map((view) => accountCard(view, extras.get(view.key) ?? [])));
    body.replaceChildren(totalsBlock(), toolbar(months), list);
  }

  function totalsBlock() {
    const { totals, unknown } = balanceTotals(views);
    const box = make('div', 'acc-totals');
    box.append(make('span', 'muted', 'Всего на счетах'));
    box.append(...(totals.size ? [...totals].map(([currency, minor]) => make('b', null, formatPlain(minor, currency))) : [make('b', null, DASH)]));
    if (unknown) box.append(make('small', null, `Без счетов, остаток которых неизвестен: ${unknown}`));
    const { debt, outside } = balanceTotals(views);
    if (debt.size) box.append(make('small', 'acc-debt', `Долг по кредиткам: ${[...debt].map(([currency, minor]) => formatPlain(minor, currency)).join(', ')} — в общий остаток не входит`));
    if (outside.size) box.append(make('small', null, `Не входит в общий остаток: ${[...outside].map(([currency, minor]) => formatPlain(minor, currency)).join(', ')}`));
    return box;
  }

  function toolbar(months) {
    const bar = make('div', 'toolbar');
    const select = make('select', 'field');
    select.setAttribute('aria-label', 'Период доходов и расходов');
    select.replaceChildren(...[['', 'Весь период'], ...months.map((key) => [key, monthTitle(key)])].map(([key, text]) => {
      const option = make('option', null, text);
      option.value = key;
      return option;
    }));
    select.value = month;
    select.addEventListener('change', () => {
      month = select.value;
      render();
      body.querySelector?.('select')?.focus?.();
    });
    bar.append(select, make('span', 'muted tiny', 'Доходы и расходы за этот период. Остаток от него не зависит.'));
    return bar;
  }

  const metaOf = (view) => [view.label.startsWith(view.bank) ? '' : [view.bank, view.tail].filter(Boolean).join(' ·· '), view.currency].filter(Boolean).join(' · ');
  function balanceNote(view) {
    if (view.isCash) return view.balance.minor === null ? 'остаток на начало не указан' : 'по записанным операциям';
    if (view.isDeposit) return 'по вашим записям, без выписки';
    if (view.isCredit && view.available !== null && view.creditLimit === null) return 'кредитка: укажите кредитный лимит в карточке счёта';
    if (view.isCredit && view.balance.minor !== null) return `долг по выписке от ${view.balance.date || DASH}`;
    if (view.balance.minor !== null) return `по выписке от ${view.balance.date || DASH}`;
    return view.lastImport ? 'в выписке нет остатка' : 'нет завершённой выписки';
  }

  /** Остаток; если он известен — кнопка окна «Остаток по дням». */
  function balanceNode(view) {
    const className = `acc-balance${view.balance.minor < 0 ? ' is-negative' : ''}`;
    if (view.balance.minor === null) return make('div', className, DASH);
    const node = button('acc-open-days', undefined, () => openBalanceDays({
      dialogs, documentRef, windowRef, title: `${view.label}: остаток по дням`, views: [view], items, context, labels: accountLabels(items, context.accounts, { reveal: true, imports: context.imports }), month, returnFocus: () => openers.get(view.key),
    }));
    node.setAttribute('aria-haspopup', 'dialog');
    node.append(make('span', className, formatPlain(view.balance.minor, view.currency)), make('span', 'stat-more', 'По дням ›'));
    return node;
  }


  /** Строка другого счёта той же карты: валюта и остаток, мельче основного; открывает его карточку. */
  function currencyLine(view) {
    const line = button('acc-currency', undefined, () => openAccount(view.key));
    line.setAttribute('aria-haspopup', 'dialog');
    line.setAttribute('aria-label', `Счёт ${view.currency}: ${view.balance.minor === null ? 'остаток неизвестен' : formatPlain(view.balance.minor, view.currency)}`);
    openers.set(view.key, line);
    line.append(make('span', `acc-currency-balance${view.balance.minor < 0 ? ' is-negative' : ''}`, view.balance.minor === null ? DASH : formatPlain(view.balance.minor, view.currency)));
    return line;
  }

  function accountCard(view, others = []) {
    const card = make('article', `card acc bank-${cardStyle(view)}${view.active ? '' : ' is-hidden-account'}`);
    const opener = button('acc-open', undefined, () => openAccount(view.key));
    opener.setAttribute('aria-haspopup', 'dialog');
    openers.set(view.key, opener);
    const mark = make('span', 'acc-mark', view.label.slice(0, 1).toLocaleUpperCase('ru'));
    mark.setAttribute('aria-hidden', 'true');
    const names = make('span', 'acc-names');
    names.append(make('span', 'acc-name', view.label), make('small', null, metaOf(view)));
    opener.append(mark, names);
    const top = make('div', 'acc-top');
    top.append(opener, ...(view.active ? [] : [make('span', 'pill', 'Скрыт')]));

    const flow = make('div', 'acc-flow');
    for (const [title, minor, className] of [['Доходы', view.income, 'is-credit'], ['Расходы', -view.expense, '']]) {
      const cellNode = make('div');
      cellNode.append(make('small', null, title), make('b', minor ? className : '', minor ? formatSigned(minor, view.currency) : formatPlain(0, view.currency)));
      flow.append(cellNode);
    }
    card.append(top, balanceNode(view));
    if (others.length) {
      const lines = make('div', 'acc-currencies');
      lines.append(...others.map(currencyLine));
      card.append(lines);
    }
    card.append(make('small', null, balanceNote(view)), flow);
    const brand = cardStyle(view) === 'freedom-super' ? mastercardMark(documentRef) : null;
    if (brand && !view.active) card.append(brand);
    if (view.active) {
      const actions = make('div', 'actions');
      if (brand) actions.append(brand);
      const link = make('a', 'btn secondary', 'Операции');
      link.setAttribute('href', '#operations');
      link.setAttribute('aria-label', `Операции счёта «${view.label}»`);
      link.addEventListener('click', () => openOperations({ accounts: [view.key, ...others.map((other) => other.key)] }));
      const limit = button('secondary', '+ Бюджет', () => openLimit(view));
      limit.setAttribute('aria-label', `Добавить лимит для счёта «${view.label}»`);
      actions.append(link, limit);
      if (view.isDeposit) {
        const add = button('primary', '+ Проценты', () => edit.deposit.interest(view, { returnFocus: () => openers.get(view.key) }));
        add.setAttribute('aria-label', `Записать проценты по «${view.label}»`);
        actions.replaceChildren(...[brand, link, add].filter(Boolean));
      }
      if (view.isCash) {
        const spend = button('primary', '+ Трата', () => edit.cash.spend({ returnFocus: () => openers.get(view.key) }));
        spend.setAttribute('aria-label', 'Записать трату наличными');
        actions.append(spend);
      }
      card.append(actions);
    }
    return card;
  }

  /** Новый лимит для этого счёта. Прежние лимиты дочитываются, пока форма открыта: без них одинаковый отклонит запись. */
  let budgets = [];
  const limitForm = createBudgetForm({
    dialogs, documentRef, edit, editor, openOperations,
    book: () => budgetBook(items, context, budgets, { today: todayOf() }),
  });
  function openLimit(view) {
    limitForm.open({ accountId: view.accountId, month: month || null, returnFocus: () => openers.get(view.key) });
    editor.loadBudgets().then((rows) => { budgets = rows; }, () => {});
  }

  /** «300 000», «300000,50» -> тиыны; пусто -> null (лимит не указан); не сумма -> undefined. */
  function parseLimit(value) {
    const raw = String(value ?? '').replace(/[\s\u00a0₸]/g, '').replace(',', '.');
    if (raw === '') return null;
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return undefined;
    const [whole, part = ''] = raw.split('.');
    const minor = Number(whole) * 100 + Number(part.padEnd(2, '0'));
    return Number.isSafeInteger(minor) ? minor : undefined;
  }

  // ---- карточка счёта ----
  function fact(label, value) {
    const row = make('div', 'kv');
    row.append(make('span', null, label), typeof value === 'string' ? make('b', null, value) : value);
    return row;
  }

  function openAccount(key) {
    const view = views.find((entry) => entry.key === key);
    if (!view) return;
    const wrap = make('label', 'fieldset');
    const input = make('input', 'field');
    input.type = 'text';
    input.value = view.name;
    // Без своего названия счёт называется так же, как раньше: «Kaspi ·· 4417» или «Наличные».
    input.placeholder = view.name ? 'Без своего названия' : view.label;
    input.setAttribute('maxlength', String(ACCOUNT_NAME_LIMIT));
    wrap.append(make('span', null, 'Название'), input);
    // Кредитка: лимит вводится здесь и меняется, когда банк его поменял.
    let limitInput = null;
    const limitWrap = make('label', 'fieldset');
    if (view.isCredit) {
      limitInput = make('input', 'field');
      limitInput.type = 'text';
      limitInput.setAttribute('inputmode', 'decimal');
      limitInput.value = view.creditLimit === null ? '' : formatPlain(view.creditLimit, view.currency).replace(/\s*(₸|[A-Z]{3})$/, '');
      limitInput.placeholder = 'Например, 300 000';
      limitWrap.append(make('span', null, `Кредитный лимит, ${view.currency === 'KZT' ? '₸' : view.currency}`), limitInput);
    }

    // Входит ли счёт в общий остаток. Доходы и расходы счёта считаются всегда.
    const totalRow = make('label', 'check');
    const totalInput = make('input');
    totalInput.type = 'checkbox';
    totalInput.checked = view.inTotal !== false;
    const totalText = make('span', null, 'Учитывать в общем остатке');
    totalText.append(make('small', 'check-note', view.isCredit ? 'У кредитки по умолчанию выключено: долг показывается отдельной строкой. Расходы считаются всегда.' : 'Доходы и расходы счёта считаются всегда.'));
    totalRow.append(totalInput, totalText);

    const facts = make('div', 'ed-sec');
    if (view.isDeposit) {
      facts.append(fact('Банк', view.bank), fact('Валюта', view.currency));
      if (view.opening) facts.append(fact(`Остаток на начало, ${parseDate(cell(view.opening.Date))?.text ?? DASH}`, formatPlain(view.opening.Amount, view.currency)));
      const row = make('div', 'btns');
      row.append(
        button('secondary', 'Изменить остаток', () => { dialog.close(); edit.deposit.setBalance(view, { returnFocus: () => openers.get(view.key) }); }),
        button('secondary', '+ Проценты', () => { dialog.close(); edit.deposit.interest(view, { returnFocus: () => openers.get(view.key) }); }),
      );
      facts.append(row, make('p', 'muted tiny field-note', 'Выписки по депозиту нет: остаток меняют переводы с карты на депозит и обратно (свяжите их в «Проверке» или в карточке операции), проценты и «Изменить остаток», если вы посмотрели точную сумму в приложении банка.'));
    } else if (view.isCash) {
      facts.append(fact('Валюта', view.currency));
      if (view.opening) {
        facts.append(fact(`Остаток на начало, ${parseDate(cell(view.opening.Date))?.text ?? DASH}`, formatPlain(view.opening.Amount, view.currency)));
        const change = button('secondary', 'Изменить остаток на начало', () => {
          const item = items.find((entry) => entry.values === view.opening);
          dialog.close();
          if (item) edit.openCard(item);
        });
        const row = make('div', 'btns');
        row.append(change);
        facts.append(row);
      }
    } else {
      const last = view.lastImport;
      if (view.isCredit) facts.append(fact('Доступно по выписке', view.available === null ? DASH : formatPlain(view.available, view.currency)));
      facts.append(fact('Банк', view.bank), fact('Номер', view.accountId), fact('Валюта', view.currency),
        fact('Последняя выписка', last ? [cell(last.Filename), parseDate(cell(last.PeriodEnd)) ? `до ${parseDate(cell(last.PeriodEnd)).text}` : ''].filter(Boolean).join(', ') || DASH : DASH));
    }
    const submit = (own) => {
      const name = cleanText(input.value);
      if (name && isNameTaken(views, view, name)) { own.say('Счёт с таким названием уже есть.'); input.focus?.(); return; }
      const limit = limitInput ? parseLimit(limitInput.value) : view.creditLimit;
      if (limit === undefined) { own.say('Лимит — сумма в тенге, например 300 000.'); limitInput.focus?.(); return; }
      const inTotal = totalInput.checked === true;
      const totalChanged = inTotal !== (view.inTotal !== false);
      const limitChanged = Boolean(limitInput) && limit !== view.creditLimit;
      if (name === view.name && !limitChanged && !totalChanged) { own.close(); return; }
      const next = { name, active: view.active, ...(limitChanged ? { creditLimit: limit } : {}), ...(totalChanged ? { inTotal } : {}) };
      const message = totalChanged ? (inTotal ? 'Счёт входит в общий остаток' : 'Счёт не входит в общий остаток') : limitChanged ? 'Кредитный лимит сохранён' : 'Название сохранено';
      store(own, view, next, message);
    };
    const dialog = dialogs.open({
      title: view.label, kind: 'side', returnFocus: () => openers.get(key),
      body: [
        make('div', 'ed-amount', view.balance.minor === null ? DASH : formatPlain(view.balance.minor, view.currency)), make('small', null, balanceNote(view)), wrap, ...(limitInput ? [limitWrap] : []), totalRow, facts,
        make('p', 'muted tiny field-note', view.active ? 'Скрытый счёт виден только здесь и не входит в общий остаток. Его операции остаются в доходах и расходах.' : 'Счёт скрыт: он виден только здесь и не входит в общий остаток. Его операции остаются в доходах и расходах.'),
      ],
      foot: (own) => [
        button('secondary', view.active ? 'Скрыть счёт' : 'Показать счёт', () => store(own, view, { name: view.name, active: !view.active }, view.active ? 'Счёт скрыт' : 'Счёт снова показан')),
        button('primary', 'Сохранить', () => submit(own)),
      ],
    });
  }

  /** Записать название и видимость; «Отменить» возвращает прежние. */
  function store(own, view, next, message) {
    const account = { bank: view.bank, accountId: view.accountId, currency: view.currency };
    const before = { name: view.savedName, active: view.active, ...('creditLimit' in next ? { creditLimit: view.creditLimit } : {}), ...('inTotal' in next ? { inTotal: view.inTotalSaved ?? null } : {}) };
    const send = (expected, wanted) => ({ operationId, now }) => editor.saveAccount({ account, expected, next: wanted, operationId, now });
    return edit.save(own, {
      send: send(before, next), message,
      undo: () => ({ send: send(next, { ...before, name: before.name.trim() }) }),
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    dialogs.destroy();
    addCash.remove();
    addDeposit.remove();
    section.remove();
  }

  reload();
  return Object.freeze({ reload, destroy });
}
