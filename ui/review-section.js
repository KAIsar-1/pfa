/**
 * QUEUE-17 (W47–W51): экран «Требуют проверки». Карточка — один вопрос, на который может ответить только пользователь.
 *
 * mountReviewSection({ root, documentRef, loadReview, resolveDuplicate, editor, onCount, onChanged }) -> { reload, apply, destroy }
 *   loadReview() -> { rows, categories, events, imports, accounts, duplicates } (js/sheets-link.js);
 *   onCount(total | null) — сколько карточек по всем счетам, для значка в шапке; null — ещё не известно;
 *   onChanged(result) — ответ записан; apply(result) — правка записана в другом разделе.
 * Сети и входа модуль не знает. Весь текст выводится через textContent.
 */
import { createDialogs } from './dialogs.js';
import { mountDuplicatesReview } from './duplicates-review.js';
import { createOperationEditor } from './operation-editor.js';
import { EDIT_REASON, REVIEWED } from '../js/change-history.js';
import { DASH, accountLabels, categoryLook, hiddenAccounts, mergeRows, ofOperations, plural, sumText, toItem, typeChanges } from './operations-model.js';
import { KINDS, reviewCards } from './review-model.js';

export const PAGE_SIZE = 20;
const ROWS_SHOWN = 5;
const cell = (value) => (value == null ? '' : String(value));
const operations = (count) => `${count} ${plural(count, 'операция', 'операции', 'операций')}`;

export function mountReviewSection({ root, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadReview, resolveDuplicate, editor, onCount = () => {}, onChanged = () => {} } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadReview !== 'function' || !editor) throw new TypeError('loadReview и editor обязательны.');
  const section = documentRef.createElement('section');
  section.className = 'operations-section review-section';
  section.setAttribute('aria-label', 'Требуют проверки');
  const dialogs = createDialogs({ host: section, documentRef, windowRef });
  const { make, button } = dialogs;

  let generation = 0;
  let destroyed = false;
  let loading = false;
  let saving = false;
  let items = [];
  let context = null;        // { categories, events, imports, accounts, duplicates }
  let labels = new Map();
  let hidden = new Set();    // скрытые счета: в фильтре их нет
  let cards = [];
  let tab = 'all';
  let limit = PAGE_SIZE;
  const accounts = new Set();
  const drafts = new Map();  // ключ карточки -> { off: Set снятых операций, category, other, open }

  const toolbar = make('div', 'review-bar');
  toolbar.hidden = true;
  const tabs = make('div', 'tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Что показать');
  const accountButton = button('field account-filter', undefined, openAccounts);
  accountButton.setAttribute('aria-haspopup', 'dialog');
  toolbar.append(tabs, accountButton);
  const body = make('div', 'review-body');
  const duplicatesHost = make('div');
  const duplicates = typeof resolveDuplicate === 'function' ? mountDuplicatesReview({
    root: duplicatesHost, documentRef, resolveDuplicate, autoload: false, onResolved: () => { reload(); },
    loadPossibleDuplicates: async () => shownDuplicates(),
  }) : null;
  section.append(toolbar, duplicatesHost, body);
  root.replaceChildren(section);

  const edit = createOperationEditor({
    dialogs, editor, onApplied, focusItem: () => {},
    state: () => ({ items, labels, categories: context?.categories ?? [], events: context?.events ?? [], imports: context?.imports ?? [], accounts: context?.accounts ?? [] }),
    onStale: () => { reload(); },
    onCategories(rows) { if (context) context.categories = rows; },
  });

  // ---- данные ----
  const accountKey = (tx) => (tx ? `${tx.bank}|${tx.accountId}` : '');
  function shownDuplicates() {
    const list = context?.duplicates ?? [];
    return accounts.size ? list.filter((pair) => accounts.has(accountKey(pair.newTx)) || accounts.has(accountKey(pair.existingTx))) : list;
  }
  function compute() {
    labels = accountLabels(items, context.accounts, { imports: context.imports });
    hidden = hiddenAccounts(context.accounts);
    for (const key of [...accounts]) if (!labels.has(key) || hidden.has(key)) accounts.delete(key);
    const all = reviewCards(items, context);
    cards = accounts.size ? reviewCards(items, { ...context, accounts }) : all;
    onCount(all.length + context.duplicates.length);
  }

  /** Ответ записан здесь или правка — в «Операциях»: карточки пересчитываются без чтения таблицы. */
  function apply(result) {
    if (destroyed || !context) return;
    const known = new Set(context.events.map((event) => event.ChangeID));
    context.events.push(...result.events.filter((event) => !known.has(event.ChangeID)));
    if (result.accounts) context.accounts = result.accounts;
    items = mergeRows(items, result.transactions);
    compute();
    render();
    if (loading) reload(); // список перечитывался во время записи и мог получить прежние строки
  }
  function onApplied(result) {
    const before = new Set(cards.map((card) => card.key));
    apply(result);
    // «Отменить» и «Повторить» нажимают в исчезающей плашке: фокус переходит на вернувшуюся карточку.
    if (!saving) {
      const nodes = [...body.children];
      const back = nodes.find((node) => node.reviewKey && !before.has(node.reviewKey));
      (back ?? nodes[0])?.querySelector?.('h2')?.focus?.({ preventScroll: !back });
    }
    onChanged(result);
  }

  // ---- состояния ----
  function showState(className, role, title, text, action = null) {
    const box = make('div', className);
    box.setAttribute('role', role);
    box.append(make('h3', null, title), make('p', null, text));
    if (action) { const row = make('div', 'btns'); row.append(action); box.append(row); }
    toolbar.hidden = true;
    duplicatesHost.hidden = true;
    body.replaceChildren(box);
  }

  function reload() {
    if (destroyed) return Promise.resolve();
    generation += 1;
    const id = generation;
    loading = true;
    section.setAttribute('aria-busy', 'true');
    // Если карточки уже на экране, они остаются: обновление идёт незаметно.
    if (!context) showState('st', 'status', 'Загрузка…', 'Читаем данные из Google Таблицы.');
    return run(id);
  }
  async function run(id) {
    let loaded = null;
    try {
      const { rows, ...rest } = await loadReview();
      loaded = { items: rows.map(toItem), rest };
    } catch { /* сообщение ниже */ }
    if (destroyed || id !== generation) return;
    loading = false;
    section.setAttribute('aria-busy', 'false');
    if (!loaded) {
      if (context) { dialogs.toast('Не удалось обновить список. На экране то, что загрузилось раньше.', { error: true, action: { label: 'Повторить', run: reload } }); return; }
      onCount(null);
      showState('st err', 'alert', 'Не удалось загрузить список', 'Проверьте подключение к Google Таблицам и повторите попытку.', button('secondary', 'Повторить', () => { reload(); }));
      return;
    }
    items = loaded.items;
    context = loaded.rest;
    compute();
    render();
    duplicates?.reload();
  }

  // ---- вкладки и счета ----
  function openAccounts() {
    const refilter = () => { limit = PAGE_SIZE; compute(); render(); duplicates?.reload(); };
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

  function renderBar() {
    const pairs = shownDuplicates().length;
    const count = (kind) => (kind === 'duplicate' ? pairs : cards.filter((card) => card.kind === kind).length);
    const entries = [['all', 'Все', cards.length + pairs], ...KINDS.map(([kind, title]) => [kind, title, count(kind)])];
    tabs.replaceChildren(...entries.map(([kind, title, total], index) => {
      const node = button(tab === kind ? 'tab is-on' : 'tab', undefined, () => {
        tab = kind;
        limit = PAGE_SIZE;
        render();
        tabs.children[index]?.focus?.();
      });
      node.setAttribute('aria-pressed', String(tab === kind));
      node.append(make('span', null, title), make('span', 'tab-count', String(total)));
      return node;
    }));
    const names = [...accounts].map((key) => labels.get(key));
    const text = names.length === 0 ? 'Все счета' : names.length === 1 ? names[0] : `Счетов: ${names.length}`;
    const arrow = make('span', null, '▾');
    arrow.setAttribute('aria-hidden', 'true');
    accountButton.replaceChildren(make('span', 'account-name', text), arrow);
    accountButton.setAttribute('aria-label', `Фильтр по счетам: ${text}`);
    accountButton.className = `field account-filter${names.length ? ' is-on' : ''}`;
    accountButton.hidden = [...labels.keys()].filter((key) => !hidden.has(key)).length < 2;
  }

  function render() {
    if (!context) return;
    const pairs = shownDuplicates().length;
    if (!cards.length && !pairs && !accounts.size) {
      showState('st ok', 'status', 'Всё проверено', 'Когда появятся новые переводы, возвраты, расходы без категории или возможные дубликаты, в шапке снова будет значок.');
      return;
    }
    toolbar.hidden = false;
    renderBar();
    duplicatesHost.hidden = tab !== 'all' && tab !== 'duplicate';
    const list = cards.filter((card) => tab === 'all' || card.kind === tab);
    if (!list.length) {
      body.replaceChildren(...(duplicatesHost.hidden || !pairs ? [emptyNote()] : []));
      return;
    }
    const nodes = list.slice(0, limit).map(cardNode);
    const left = list.length - limit;
    if (left > 0) {
      nodes.push(button('secondary is-full', `Показать ещё (осталось ${left})`, () => {
        const from = limit;
        limit += PAGE_SIZE;
        render();
        focusCard(from);
      }));
    }
    body.replaceChildren(...nodes);
  }
  function emptyNote() {
    const box = make('div', 'st');
    box.setAttribute('role', 'status');
    box.append(make('h3', null, 'Здесь пусто'), make('p', null, 'Для этого вида и выбранных счетов вопросов нет.'));
    return box;
  }
  function focusCard(index) {
    const shown = body.children[Math.min(index, body.children.length - 1)];
    (shown?.querySelector?.('h2') ?? tabs.children[0])?.focus?.();
  }

  // ---- карточки ----
  const draftOf = (card) => {
    if (!drafts.has(card.key)) drafts.set(card.key, { off: new Set(), category: '', other: '', open: false, rule: false });
    return drafts.get(card.key);
  };

  /** Записать ответ; пока идёт запись, остальные карточки не нажимаются. */
  async function answer(card, write) {
    if (saving) return;
    saving = true;
    body.inert = true;
    const index = [...body.children].findIndex((node) => node.reviewKey === card.key);
    const draft = drafts.get(card.key);
    drafts.delete(card.key);
    let done = false;
    try { done = await write(); } finally {
      saving = false;
      body.inert = false;
    }
    if (destroyed) return;
    if (done) focusCard(Math.max(0, index));
    else if (draft && !drafts.has(card.key)) drafts.set(card.key, draft);
  }
  const save = (card, changes, message, rule = null) => answer(card, () => edit.save(null, { items: changes, reason: EDIT_REASON.REVIEW, message, rule }));

  function cardNode(card) {
    const node = make('article', 'card review-card');
    node.reviewKey = card.key;
    const fill = () => node.replaceChildren(...content(card, fill).filter(Boolean));
    fill();
    return node;
  }
  function head(title, note, question) {
    const box = make('div', 'section-head');
    const text = make('div');
    const heading = make('h2', null, title);
    heading.setAttribute('tabindex', '-1');
    text.append(heading);
    if (note) text.append(make('p', 'muted', note));
    box.append(text, make('span', 'pill warn', question));
    return box;
  }
  function actions(...nodes) {
    const box = make('div', 'actions');
    box.append(...nodes);
    return box;
  }
  const hint = (text) => make('p', 'muted tiny', text);
  const accountOf = (item) => labels.get(item.accountKey) ?? DASH;

  function rowText(item, withName) {
    const text = make('span', 'op-text');
    if (withName) text.append(make('span', 'operation-desc', item.description));
    text.append(make(withName ? 'small' : 'span', null, `${item.dateText}, ${accountOf(item)}`));
    if (item.comment) text.append(make('small', null, item.comment));
    return text;
  }
  const amount = (item) => make('span', `operation-amount${item.amount?.kind === 'credit' ? ' is-credit' : ''}`, item.amount?.text ?? DASH);

  /** Операции карточки; если их несколько, любую можно снять галочкой и ответить по ней отдельно. */
  function rows(card, redraw) {
    const box = make('div', 'review-rows');
    if (card.ops.length === 1) {
      const row = make('div', 'review-row');
      row.append(rowText(card.ops[0], false), amount(card.ops[0]));
      box.append(row);
      return box;
    }
    const draft = draftOf(card);
    const shown = draft.open ? card.ops : card.ops.slice(0, ROWS_SHOWN);
    box.append(...shown.map((item) => {
      const row = make('label', 'review-row');
      const input = make('input');
      input.type = 'checkbox';
      input.checked = !draft.off.has(item.id);
      input.setAttribute('aria-label', `${item.dateText}, ${item.amount?.text ?? DASH}`);
      input.addEventListener('change', () => { if (input.checked) draft.off.delete(item.id); else draft.off.add(item.id); redraw.actions(); });
      row.append(input, rowText(item, false), amount(item));
      return row;
    }));
    if (card.ops.length > shown.length) box.append(button('linkish review-more', `Показать остальные: ${card.ops.length - shown.length}`, () => { draft.open = true; redraw(); }));
    return box;
  }

  function categoryField(card, label, redraw) {
    const draft = draftOf(card);
    const type = card.ops[0].signed < 0 ? 'Expense' : 'Income';
    const wrap = make('div', 'fieldset');
    const field = button('field cat-field', undefined, () => edit.pickCategory({
      title: 'Категория', type, current: draft.category,
      onPick: (id) => { draft.category = id; redraw(); redraw.field?.focus?.(); },
    }));
    const arrow = make('span', 'chev', '▾');
    arrow.setAttribute('aria-hidden', 'true');
    field.append(draft.category ? edit.tag(categoryLook(context.categories, draft.category)) : make('span', 'muted', 'Выберите категорию'), arrow);
    redraw.field = field;
    wrap.append(make('span', null, label), field);
    return wrap;
  }

  function content(card, redraw) {
    if (card.cash) return cashContent(card);
    if (card.deposit) return depositContent(card);
    if (card.pair) return pairContent(card);
    if (card.kind === 'refund') return refundContent(card);
    return groupContent(card, redraw);
  }

  function groupContent(card, redraw) {
    const draft = draftOf(card);
    const [first] = card.ops;
    const isTransfer = card.kind === 'transfer';
    const out = first.signed < 0;
    const footer = make('div', 'actions');
    const withRule = !isTransfer && edit.canRule(first);
    const ruleBox = withRule ? edit.ruleRow(first, (checked) => { draft.rule = checked; }) : null;
    if (ruleBox) ruleBox.input.checked = draft.rule;
    /** Снятая галочка меняет только кнопки: фокус остаётся на ней. */
    redraw.actions = () => {
      const chosen = card.ops.filter((item) => !draft.off.has(item.id));
      const count = card.ops.length > 1 ? `: ${chosen.length}` : '';
      const send = (type, message) => save(card, chosen.map((item) => edit.change(item, {
        ...(isTransfer ? typeChanges(item, type) : {}), ...(type !== 'Transfer' && draft.category ? { CategoryID: draft.category } : {}),
      })), message, withRule && draft.rule ? edit.ruleOf(first, draft.category) : null);
      const nodes = isTransfer ? [
        button('secondary', `Между своими счетами${count}`, () => send('Transfer', `Отмечено как перевод между своими счетами: ${operations(chosen.length)}`)),
        out ? button('primary', `Это расход${count}`, () => send('Expense', `Записано в расходы: ${operations(chosen.length)}`))
          : button('primary', `Это доход${count}`, () => send('Income', `Записано в доходы: ${operations(chosen.length)}`)),
      ] : [button('primary', `Сохранить${count}`, () => send('Expense', `Категория «${categoryLook(context.categories, draft.category).text}» у ${ofOperations(chosen.length)}`))];
      for (const node of nodes) node.disabled = chosen.length === 0 || (!isTransfer && !draft.category);
      footer.replaceChildren(...nodes);
    };
    redraw.actions();
    return [
      head(first.description, card.ops.length > 1 ? `${operations(card.ops.length)}, ${sumText(card.ops)}` : '', isTransfer ? 'Перевод?' : 'Категория?'),
      rows(card, redraw),
      isTransfer ? hint(out ? 'Оплата человеку или за услугу — это расход. Перевод между своими счетами расходом не считается.' : 'Деньги от другого человека — это доход. Перевод между своими счетами доходом не считается.') : null,
      categoryField(card, isTransfer ? `Категория, если это ${out ? 'расход' : 'доход'} (необязательно)` : 'Категория', redraw),
      ruleBox?.label,
      footer,
    ];
  }

  /** Снятие в банкомате: деньги не потрачены, а перешли из карты в кошелёк. */
  function cashContent(card) {
    const [item] = card.ops;
    const single = (type, message) => save(card, [edit.change(item, typeChanges(item, type))], message);
    return [
      head(item.description, '', 'Снятие?'), rows(card),
      hint('Снятие — ещё не расход: деньги перешли в кошелёк. Расходом станет то, что вы купите за наличные.'),
      actions(
        button('secondary', 'Между своими счетами', () => single('Transfer', 'Отмечено как перевод между своими счетами')),
        button('secondary', 'Это расход', () => single('Expense', 'Записано в расходы')),
        button('primary', 'Перевести на «Наличные»', () => edit.cash.ensure(() => answer(card, () => edit.cash.move(null, item)))),
      ),
    ];
  }

  /** Перевод, похожий на депозит: связать с депозитом или ответить, что это другое. */
  function depositContent(card) {
    const [item] = card.ops;
    const out = item.signed < 0;
    const single = (type, message) => save(card, [edit.change(item, typeChanges(item, type))], message);
    const known = card.suggested ? edit.deposit.list().find((entry) => entry.key === card.suggested) : null;
    return [
      head(item.description, known ? `В прошлый раз такой перевод был ${out ? 'на' : 'с'} «${known.label}».` : '', out ? 'На депозит?' : 'С депозита?'),
      rows(card),
      hint(out ? 'Перевод на свой депозит — не расход: деньги остались вашими, остаток депозита вырастет.' : 'Деньги со своего депозита — не доход: остаток депозита уменьшится.'),
      actions(
        button('secondary', 'Между своими счетами', () => single('Transfer', 'Отмечено как перевод между своими счетами')),
        button('secondary', out ? 'Это расход' : 'Это доход', () => single(out ? 'Expense' : 'Income', out ? 'Записано в расходы' : 'Записано в доходы')),
        button('primary', known ? `${out ? 'На' : 'С'} «${known.label}»` : out ? 'На депозит' : 'С депозита', () => {
          const run = (account) => answer(card, () => edit.deposit.move(null, item, account));
          if (known) run(known); else edit.deposit.pick(item, run, card.suggested);
        }),
      ),
    ];
  }

  function pairContent(card) {
    const draft = draftOf(card);
    const [item] = card.ops;
    const out = item.signed < 0;
    const current = () => card.options.find((option) => option.id === draft.other) ?? card.options[0];
    const side = (node, label, operation) => node.replaceChildren(make('small', null, label), rowText(operation, true), amount(operation));
    const own = make('div', 'review-side');
    const other = make('div', 'review-side');
    side(own, out ? 'Списание' : 'Зачисление', item);
    const note = hint('');
    const draw = () => {
      side(other, out ? 'Зачисление' : 'Списание', current());
      note.textContent = `Связанный перевод не считается ни расходом, ни доходом.${current().type === 'Income' ? ' Сейчас зачисление записано как доход.' : ''}`;
    };
    draw();
    const sides = make('div', 'review-pair');
    sides.append(...(out ? [own, other] : [other, own]));
    let choice = null;
    if (card.options.length > 1) {
      choice = make('label', 'fieldset');
      const select = make('select', 'field');
      select.replaceChildren(...card.options.map((option) => {
        const node = make('option', null, `${option.dateText}, ${accountOf(option)}, ${option.description}`);
        node.value = option.id;
        return node;
      }));
      select.value = current().id;
      select.addEventListener('change', () => { draft.other = select.value; draw(); });
      choice.append(make('span', null, `Подходящих операций: ${card.options.length}`), select);
    }
    const single = (type, message) => save(card, [edit.change(item, typeChanges(item, type))], message);
    return [
      head('Перевод между своими счетами', '', 'Перевод?'), sides, choice, note,
      actions(
        button('secondary', out ? 'Это расход' : 'Это доход', () => single(out ? 'Expense' : 'Income', out ? 'Записано в расходы' : 'Записано в доходы')),
        button('secondary', 'Перевод без пары', () => single('Transfer', 'Отмечено как перевод между своими счетами')),
        button('primary', 'Связать', () => answer(card, () => edit.linkPair(null, item, current()))),
      ),
    ];
  }

  function refundContent(card) {
    const [item] = card.ops;
    const lost = cell(item.values.RelatedTransactionID) !== '';
    const choose = button('primary', 'Выбрать покупку', () => edit.pickPurchase(item, {
      onPick: (purchase) => save(card, [edit.change(item, { RelatedTransactionID: purchase.id })], 'Возврат привязан к покупке'),
      onNone: () => save(card, [edit.change(item, { RelationshipStatus: REVIEWED, ...(lost ? { RelatedTransactionID: '' } : {}) })], 'Отмечено: покупки нет в списке'),
    }));
    return [
      head(item.description, '', 'За что?'), rows(card),
      hint(lost ? 'Покупка, к которой был привязан возврат, больше не учитывается в расходах. Выберите другую.' : 'Пока покупка не выбрана, возврат не уменьшает расходы и не считается доходом.'),
      actions(button('secondary', 'Это доход', () => save(card, [edit.change(item, typeChanges(item, 'Income'))], 'Записано в доходы')), choose),
    ];
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    dialogs.destroy();
    duplicates?.destroy();
    section.remove();
  }

  reload();
  return Object.freeze({ reload, apply, destroy });
}
