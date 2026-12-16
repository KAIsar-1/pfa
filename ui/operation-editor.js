/**
 * QUEUE-16, 17: карточка операции, тип, категория, связь перевода, покупка для возврата и действия с выбранными.
 *
 * createOperationEditor({ dialogs, editor, state, onApplied, onCategories, onStale, focusItem, newId })
 *   editor — js/sheets-link.js: { edit, addSpending, createCashAccount, moveToCash, saveAccount, rememberRule, saveRules, seedCategories, createCategory }; сети и входа модуль не знает.
 *   state() -> { items, categories, events, imports, accounts, labels } — то, что сейчас показано.
 *   onApplied(result) — записано; onCategories(rows) — лист Categories изменился; onStale() — список нужно перечитать.
 */
import { editBlock, pairTransferId } from '../js/transaction-edit.js';
import { EDIT_REASON, REVIEWED, appliedEvents, isManualCategory } from '../js/change-history.js';
import { invertRules, isPattern } from '../js/rules.js';
import { DEFAULT_SPENDING, isAnyOpening, isCashLeg, isCashRow, isLegRow, isManualAccountRow, isManualRow, isOpening, isSpending } from '../js/cash-account.js';
import { isDepositLeg, isDepositOpening, isDepositRow } from '../js/deposit-account.js';
import { createDepositForms } from './deposit-form.js';
import { createCashForms } from './cash-form.js';
import { DASH, HIDDEN_LABEL, categoryLook, fold, formatPlain, hasCategory, hiddenAccounts, isEditable, isLinked, ofOperations, parseDate, plural, similarTo, typeChanges, typeLabel, typeOptions } from './operations-model.js';
import { pairFinder, purchasesFor, usableItems } from './review-model.js';

const COMMENT_MAX = 500;
const NAME_MAX = 40;
const PURCHASES_SHOWN = 30;
const FIELD = { CategoryID: 'Категория', Comment: 'Комментарий', Status: 'Учёт', Type: 'Тип', TransferID: 'Вторая сторона перевода', RelatedTransactionID: 'Покупка', RelationshipStatus: 'Проверка', Amount: 'Сумма', Date: 'Дата', Description: 'Описание' };
const TYPE_NAMES = { Transfer: 'Перевод между своими счетами' };
const TYPE_NOTES = {
  Transfer: 'Не считается ни расходом, ни доходом.',
  Refund: 'Уменьшает расходы по категории покупки. Доходом не считается.',
};
const REASON_TEXT = {
  [EDIT_REASON.MANUAL]: 'изменено вручную',
  [EDIT_REASON.SIMILAR]: 'вместе с похожими',
  [EDIT_REASON.EXCLUDE]: 'исключена вручную',
  [EDIT_REASON.RESTORE]: 'возвращена в учёт',
  [EDIT_REASON.UNDO]: 'возврат прежнего значения',
  [EDIT_REASON.REVIEW]: 'ответ в «Требуют проверки»',
  [EDIT_REASON.LINK]: 'перевод связан',
  [EDIT_REASON.UNLINK]: 'связь снята',
  [EDIT_REASON.CREATE]: 'внесено вручную',
  [EDIT_REASON.RULE]: 'поставлено правилом при загрузке выписки',
};
const cell = (value) => (value == null ? '' : String(value));
const cleanText = (value) => cell(value).replace(/\s+/g, ' ').trim();

function reasonText(reason) {
  if (Object.hasOwn(REASON_TEXT, cell(reason))) return REASON_TEXT[reason];
  if (cell(reason).startsWith('USER_MARKED_DUPLICATE')) return 'решение «Дубликат»';
  return cell(reason).startsWith('Отмена импорта') ? 'отмена импорта' : 'другое';
}

function timeText(value) {
  const date = new Date(cell(value));
  if (Number.isNaN(date.getTime())) return DASH;
  const two = (number) => String(number).padStart(2, '0');
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** Код ошибки для сообщения: только техническое имя, без значений ячеек. */
function errorText(error, fallback) {
  const known = ['TransactionEditError', 'CategoryError'].includes(error?.name);
  const code = error?.reason ?? error?.code ?? error?.name;
  const shown = typeof code === 'string' && /^[A-Za-z][A-Za-z_]{2,40}$/.test(code) ? ` (код: ${code})` : '';
  return `${known ? error.message : fallback}${known && error.name === 'CategoryError' ? '' : shown}`;
}

export function createOperationEditor({ dialogs, editor, state, onApplied, onCategories, onStale, focusItem, newId = () => globalThis.crypto.randomUUID() }) {
  const { make, button } = dialogs;

  const eventsOf = (id) => state().events.filter((event) => cell(event.TransactionID) === id);
  const isManual = (item) => isManualCategory(item.values, eventsOf(item.id));
  const blockOf = (item) => (isEditable(item)
    ? editBlock(item.values, state())
    : { code: 'NO_VERSION', message: 'В таблице у операции нет ключа или времени изменения, поэтому менять её небезопасно.' });

  // ---- запись ----
  const writing = new WeakSet(); // окна, из которых запись уже идёт: второе нажатие ничего не делает

  /**
   * Записать и показать итог. view — окно, из которого начали, или null (отмена из уведомления).
   * Повтор отправляет то же действие с тем же ключом: двойных записей не будет. Промис: записано ли с первого раза.
   * send(attempt) — другая запись вместо правки операций; undo(result) — чем её отменить: параметры save или null.
   * rule — вместе с правкой запомнить правило категории (js/rules.js): сначала операции, потом правило.
   */
  function save(view, { items = [], reason, message, undoable = true, send: ownSend = null, undo: undoOf = null, after = null, rule = null }) {
    const send = rule ? (attempt) => editWithRule(attempt, rule) : ownSend;
    const attempt = { items, reason, operationId: newId(), now: new Date().toISOString() };
    const before = new Map(state().items.map((item) => [item.id, item.values]));
    const run = async () => {
      if (view && writing.has(view)) return false;
      if (view) writing.add(view);
      if (view?.isOpen()) view.busy('Сохраняем…');
      else dialogs.toast('Сохраняем…', { sticky: true });
      let result;
      try {
        result = await (send ? send(attempt) : editor.edit(attempt));
      } catch (error) {
        showFailure(error);
        return false;
      } finally {
        if (view) writing.delete(view);
      }
      onApplied(result);
      view?.close();
      const reverse = () => items.map(({ transactionId, changes }) => ({
        transactionId, expectedUpdatedAt: result.changedAt,
        changes: Object.fromEntries(Object.keys(changes).map((field) => [field, cell(before.get(transactionId)?.[field])])),
      }));
      const back = rule ? undoWithRule(reverse(), result.ruleChanges) : send ? undoOf?.(result) : undoable ? { items: reverse() } : null;
      const undo = back ? { label: 'Отменить', run: () => save(null, { reason: EDIT_REASON.UNDO, message: 'Изменение отменено', undoable: false, ...back }) } : null;
      if (result.ruleError) {
        dialogs.toast(`${message}, но правило не создано. ${errorText(result.ruleError, 'Не удалось его записать.')}`, { error: true, action: { label: 'Повторить', run: () => save(null, { rule }) } });
      } else if (rule) dialogs.toast([message, ruleText(result.ruleChanges)].filter(Boolean).join('. '), { action: undo });
      else if (message) dialogs.toast(message, { action: undo });
      else dialogs.hideToast();
      after?.(result);
      return true;
    };
    const showFailure = (error) => {
      const text = errorText(error, 'Не удалось записать изменение.');
      const retry = error?.retryable === true;
      if (!view?.isOpen()) {
        dialogs.toast(text, { error: true, sticky: true, action: retry ? { label: 'Повторить', run } : { label: 'Обновить список', run: onStale } });
        return;
      }
      view.fail(text, [
        button('secondary', retry ? 'Закрыть и обновить список' : 'Закрыть', () => { view.close(); if (retry) onStale(); }),
        retry ? button('primary', 'Повторить', run) : button('primary', 'Обновить список', () => { view.close(); onStale(); }),
      ]);
    };
    return run();
  }

  // ---- правило вместе с категорией ----

  const NOTHING = Object.freeze({ transactions: [], events: [] });
  /** Операции записаны, а правило нет: об этом говорит ruleError, сама правка не теряется. */
  async function editWithRule(attempt, rule) {
    const result = attempt.items.length ? await editor.edit(attempt) : NOTHING;
    try {
      const made = await editor.rememberRule({ rule, operationId: attempt.operationId, now: attempt.now });
      return { ...result, events: [...result.events, ...made.events], ruleChanges: made.changes };
    } catch (error) {
      if (!attempt.items.length) throw error;
      return { ...result, ruleError: error, ruleChanges: [] };
    }
  }
  function undoWithRule(items, ruleChanges) {
    if (!ruleChanges.length) return items.length ? { items } : null;
    return {
      items,
      send: async (attempt) => {
        const result = items.length ? await editor.edit(attempt) : NOTHING;
        const made = await editor.saveRules({ changes: invertRules(ruleChanges), operationId: attempt.operationId, now: attempt.now });
        return { ...result, events: [...result.events, ...made.events] };
      },
    };
  }
  const ruleText = ([made]) => (!made ? 'Такое правило уже есть' : made.expected ? 'Правило обновлено' : 'Правило создано');
  /** Правило по этой операции: тот же текст описания и тот же вид. У внесённых вручную описание не из выписки. */
  const canRule = (item) => cell(item.values.ImportID) !== '' && !isCashRow(item.values) && hasCategory(item) && isPattern(item.description);
  const ruleOf = (item, categoryId) => ({ pattern: cleanText(item.description), type: item.type, categoryId });
  const ruleRow = (item, onChange) => checkRow('Создать правило для новых выписок', `Если в описании есть «${item.description}». Записанные операции не изменятся.`, onChange);

  const change = (item, changes, reason) => ({ transactionId: item.id, expectedUpdatedAt: item.values.UpdatedAt, changes, ...(reason ? { reason } : {}) });

  // ---- части окон ----

  function categoryTag(id) {
    const look = id ? categoryLook(state().categories, id) : { text: 'Без категории', tone: 'none' };
    return tag(look);
  }
  function tag({ text, tone }) {
    if (tone === 'none') return make('span', 'cat pill warn', text);
    const node = make('span', `cat${tone ? ` is-${tone}` : ''}`);
    if (tone && tone !== 'missing') node.append(make('i', 'dot'));
    node.append(make('span', null, text));
    return node;
  }
  function pair(label, value) {
    const row = make('div', 'kv');
    row.append(make('span', null, label), make('b', null, value));
    return row;
  }
  function checkRow(title, note, onChange) {
    const label = make('label', 'check');
    const input = make('input');
    input.type = 'checkbox';
    if (onChange) input.addEventListener('change', () => onChange(input.checked === true));
    const text = make('span', null, title);
    if (note) text.append(make('small', 'check-note', note));
    label.append(input, text);
    return { label, input };
  }
  function info(title, text) {
    dialogs.open({ title, body: make('p', null, text), foot: (view) => button('primary', 'Понятно', view.close) });
  }

  // ---- выбор категории ----

  /** Если категорий ещё нет, сначала предлагает записать стартовый список. */
  function pickCategory({ title, type, current = '', onPick }) {
    const view = dialogs.open({ title });
    const wait = async (action, done) => {
      view.busy('Записываем в таблицу…');
      try {
        const result = await action();
        done(result);
      } catch (error) {
        view.fail(errorText(error, 'Не удалось записать категории.'), [button('primary', 'Назад', () => { view.close(); pickCategory({ title, type, current, onPick }); })]);
      }
    };
    const restart = () => { view.close(); pickCategory({ title, type, current, onPick }); };
    const choose = (id) => { view.close(); onPick(id); };

    if (!state().categories.length) {
      view.setBody([
        make('p', null, 'В таблице пока нет категорий. Записать стартовый список на лист «Categories»?'),
        make('p', 'muted', 'Расходы: Продукты, Жильё, Транспорт, Кафе, Одежда, Здоровье, Связь и подписки, Прочее. Доходы: Зарплата, Прочие доходы.'),
        make('p', 'muted tiny', 'Свои категории можно добавить потом в этом же окне.'),
      ]);
      view.setFoot([
        button('secondary', 'Не сейчас', view.close),
        button('primary', 'Записать список', () => wait(() => editor.seedCategories(), (rows) => { onCategories(rows); restart(); })),
      ]);
      return;
    }

    const field = make('input', 'field');
    field.type = 'search';
    field.placeholder = 'Найти или создать категорию';
    field.setAttribute('aria-label', 'Найти или создать категорию');
    field.setAttribute('maxlength', String(NAME_MAX));
    const options = make('div', 'cat-list');
    const draw = () => {
      const name = cleanText(field.value);
      const active = state().categories.filter((row) => row.IsActive === true);
      const same = state().categories.find((row) => fold(row.Name) === fold(name));
      const nodes = active.filter((row) => row.Type === type && fold(row.Name).includes(fold(name))).map((row) => {
        const id = cell(row.CategoryID);
        const option = button('cat-opt', undefined, () => choose(id));
        option.append(tag(categoryLook(state().categories, id)));
        if (id === current) option.append(make('span', 'cur', 'сейчас'));
        return option;
      });
      if (name && !same) {
        nodes.push(button('cat-opt is-new', `+ Создать «${name}»`, () => wait(() => editor.createCategory({ name, type }), ({ category, categories }) => {
          onCategories(categories);
          choose(cell(category.CategoryID));
        })));
      } else if (same && same.Type !== type) {
        nodes.push(make('p', 'muted tiny', `«${cell(same.Name)}» уже есть среди ${type === 'Expense' ? 'доходов' : 'расходов'}.`));
      } else if (same && same.IsActive !== true) {
        nodes.push(make('p', 'muted tiny', `«${cell(same.Name)}» отключена в таблице (столбец IsActive).`));
      }
      if (!name) nodes.push(make('p', 'muted tiny', 'Чтобы создать свою, введите её название сверху.'));
      options.replaceChildren(...nodes);
    };
    field.addEventListener('input', draw);
    draw();
    view.setBody([field, options]);
  }

  // ---- связь перевода и покупка для возврата ----

  const accountOf = (item) => state().labels.get(item.accountKey) ?? DASH;
  function itemOption(item, onClick, note = '') {
    const option = button('cat-opt item-opt', undefined, onClick);
    const text = make('span', 'op-text');
    text.append(make('span', 'operation-desc', item.description), make('small', null, `${item.dateText}, ${accountOf(item)}`));
    if (note) text.append(make('small', 'item-warn', note));
    option.append(text, make('span', 'operation-amount', item.amount ? item.amount.text : DASH));
    return option;
  }

  /** Записать две операции как стороны одного перевода. Доход второй стороны становится переводом. */
  function linkPair(view, one, two) {
    const [debit, credit] = one.signed < 0 ? [one, two] : [two, one];
    const TransferID = pairTransferId(debit.id, credit.id);
    const items = [debit, credit].map((item) => {
      const changes = typeChanges(item, 'Transfer');
      delete changes.RelationshipStatus;
      if (cell(item.values.RelationshipStatus) === REVIEWED) changes.RelationshipStatus = '';
      return change(item, { ...changes, TransferID });
    });
    return save(view, { items, reason: EDIT_REASON.LINK, message: 'Перевод связан' });
  }

  function pickPair(item, options, onPick) {
    const view = dialogs.open({ title: 'Вторая сторона перевода' });
    const list = make('div', 'cat-list');
    list.append(...options.map((other) => itemOption(other, () => { view.close(); onPick(other); }, other.type === 'Income' ? 'Сейчас считается доходом, станет переводом.' : '')));
    view.setBody([make('p', 'muted', 'Другой ваш счёт, та же сумма, разница не больше 3 дней.'), list]);
  }

  /** Выбрать покупку, за которую вернули деньги. onNone — ответ «покупки в приложении нет». */
  function pickPurchase(refund, { onPick, onNone = null }) {
    const { items, events, imports } = state();
    const purchases = purchasesFor(refund, usableItems(items, { events, imports }));
    const field = make('input', 'field');
    field.type = 'search';
    field.placeholder = 'Описание, сумма или дата';
    field.setAttribute('aria-label', 'Найти покупку');
    const list = make('div', 'cat-list');
    const draw = () => {
      const query = fold(field.value);
      const compact = query.replace(/\s/g, '').replace('.', ',');
      const found = purchases.filter((item) => !query || fold(`${item.description} ${item.dateText}`).includes(query) || cell(item.amount?.text).replace(/\s/g, '').includes(compact));
      const nodes = found.slice(0, PURCHASES_SHOWN).map((item) => itemOption(item, () => { view.close(); onPick(item); },
        Math.abs(item.signed ?? 0) < Math.abs(refund.signed ?? 0) ? 'Меньше возврата: в расчёт пойдёт только сумма покупки.' : ''));
      if (!found.length) nodes.push(make('p', 'muted', purchases.length ? 'Ничего не найдено.' : 'На этом счёте нет расходов до даты возврата.'));
      if (found.length > PURCHASES_SHOWN) nodes.push(make('p', 'muted tiny', `Показаны первые ${PURCHASES_SHOWN} из ${found.length}. Уточните поиск.`));
      list.replaceChildren(...nodes);
    };
    field.addEventListener('input', draw);
    const view = dialogs.open({
      title: 'За что вернули деньги', body: [field, list],
      foot: (own) => (onNone ? button('secondary', 'Покупки нет в списке', () => { own.close(); onNone(); }) : null),
    });
    draw();
  }

  // ---- карточка операции ----

  function openCard(item) {
    const { items, categories, imports, labels } = state();
    const block = blockOf(item);
    const readOnly = item.archived || Boolean(block);
    const linked = isLinked(item);
    const types = readOnly || linked ? [] : typeOptions(item);
    const manualRow = !readOnly && isManualRow(item.values);
    // «Трата наличными» без описания с другими такими же ничего общего не имеет.
    const similar = types.length && !(isSpending(item.values) && item.description === DEFAULT_SPENDING) ? similarTo(item, items).filter((entry) => !blockOf(entry) && !isLinked(entry)) : [];
    const manual = new Set(similar.filter(isManual));
    let category = item.categoryId;
    let type = item.type;
    let purchaseId = cell(item.values.RelatedTransactionID);

    const body = [
      make('div', `ed-amount${item.amount?.kind === 'credit' ? ' is-credit' : ''}`, item.amount ? item.amount.text : DASH),
      make('div', 'ed-name', item.description),
    ];
    const own = manualRow ? cash.manualFields(item) : null;
    if (own) body.push(...own.nodes);
    if (item.archived) body.push(notice('Исключена из учёта', block ? block.message : 'Строка хранится в таблице, но в итогах её нет.'));
    else if (block) body.push(notice('Сейчас изменить нельзя', block.message));

    const similarBox = checkRow(`Изменить и похожие: ${similar.length}`,
      `С тем же описанием и типом.${manual.size ? ` Из них ${manual.size} с категорией, поставленной вручную: их не трогаем.` : ''}`,
      (checked) => { manualBox.label.hidden = !checked; });
    const manualBox = checkRow(`Менять и поставленные вручную: ${manual.size}`);
    manualBox.label.className = 'check is-nested';
    manualBox.label.hidden = true;

    const ruleBox = ruleRow(item);
    const ruleFor = () => !readOnly && type === item.type && category !== '' && canRule(item);

    const typeNote = make('p', 'muted tiny');
    if (types.length) {
      const wrap = make('label', 'fieldset');
      const select = make('select', 'field');
      select.replaceChildren(...types.map((key) => {
        const option = make('option', null, TYPE_NAMES[key] ?? typeLabel(key));
        option.value = key;
        return option;
      }));
      select.value = type;
      select.addEventListener('change', () => { type = select.value; syncType(); });
      wrap.append(make('span', null, 'Тип'), select);
      body.push(wrap);
    } else {
      body.push(pair('Тип', typeLabel(item.type)));
    }
    body.push(typeNote);

    const purchaseWrap = make('div', 'fieldset');
    const purchaseButton = button('field cat-field', undefined, () => pickPurchase(item, { onPick: (found) => { purchaseId = found.id; syncType(); purchaseButton.focus?.(); } }));
    purchaseButton.disabled = readOnly;
    purchaseWrap.append(make('span', null, 'Покупка, за которую вернули деньги'), purchaseButton);

    let categoryWrap = null;
    if (types.length ? types.some((key) => hasCategory({ type: key })) : hasCategory(item)) {
      const wrap = make('div', 'fieldset');
      categoryWrap = wrap;
      const pick = button('field cat-field', undefined, () => pickCategory({ title: 'Категория', type, current: category, onPick: (id) => { category = id; paint(); syncType(); pick.focus?.(); } }));
      const paint = () => {
        const arrow = make('span', 'chev', '▾');
        arrow.setAttribute('aria-hidden', 'true');
        pick.replaceChildren(categoryTag(category), arrow);
      };
      pick.disabled = readOnly;
      paint();
      wrap.append(make('span', null, 'Категория'), pick);
      body.push(wrap);
    }
    body.push(purchaseWrap);
    if (similar.length) body.push(similarBox.label);
    if (manual.size) body.push(manualBox.label);
    body.push(ruleBox.label);
    if (item.type === 'Transfer') body.push(transferBlock(item, readOnly, () => view));

    /** Показать поля, которые есть у выбранного типа. */
    function syncType() {
      typeNote.textContent = TYPE_NOTES[type] ?? '';
      typeNote.hidden = !TYPE_NOTES[type];
      if (categoryWrap) categoryWrap.hidden = !hasCategory({ type });
      purchaseWrap.hidden = type !== 'Refund';
      similarBox.label.hidden = type === 'Refund'; // у каждого возврата своя покупка
      ruleBox.label.hidden = !ruleFor();
      const purchase = purchaseId ? items.find((entry) => entry.id === purchaseId) : null;
      const arrow = make('span', 'chev', '▾');
      arrow.setAttribute('aria-hidden', 'true');
      purchaseButton.replaceChildren(make('span', purchaseId ? null : 'muted', purchase ? `${purchase.description}, ${purchase.dateText}, ${purchase.amount?.text ?? DASH}` : purchaseId ? 'Покупки нет в таблице' : 'Выберите покупку'), arrow);
    }
    syncType();

    const commentWrap = make('label', 'fieldset');
    const comment = make('input', 'field');
    comment.type = 'text';
    comment.value = item.comment;
    comment.placeholder = 'Например: подарок на день рождения';
    comment.setAttribute('maxlength', String(COMMENT_MAX));
    comment.disabled = readOnly;
    commentWrap.append(make('span', null, 'Комментарий'), comment);
    body.push(commentWrap);

    const facts = make('div', 'ed-sec');
    const source = imports.find((entry) => cell(entry.ImportID) === cell(item.values.ImportID));
    facts.append(...(own ? [] : [pair('Дата', item.dateText)]), pair('Счёт', accountText(item, labels)));
    if (source && cell(source.Filename)) facts.append(pair('Файл выписки', cell(source.Filename)));
    facts.append(make('p', 'muted tiny', originText(item)));
    body.push(facts, historyBlock(item, readOnly, () => view));

    const view = dialogs.open({
      title: 'Операция', kind: 'side', body, returnFocus: () => focusItem(item.id),
      foot: () => {
        if (item.archived) {
          return block ? null : button('primary', 'Вернуть в учёт', () => save(view, { items: [change(item, { Status: 'Confirmed' })], reason: EDIT_REASON.RESTORE, message: 'Операция снова учитывается' }));
        }
        if (readOnly) return null;
        return [isAnyOpening(item.values) ? null : button('danger', 'Исключить из учёта', () => exclude([item], view)), button('primary', 'Сохранить', submit)];
      },
    });

    function submit() {
      const manualChanges = own ? own.read(view) : {};
      if (!manualChanges) return;
      const changes = { ...manualChanges };
      const text = cleanText(comment.value);
      const withCategory = hasCategory({ type });
      if (type !== item.type) Object.assign(changes, typeChanges(item, type));
      if (withCategory && category !== item.categoryId) changes.CategoryID = category;
      if (type === 'Refund' && purchaseId && purchaseId !== cell(item.values.RelatedTransactionID)) {
        changes.RelatedTransactionID = purchaseId;
        if (cell(item.values.RelationshipStatus) === REVIEWED) changes.RelationshipStatus = '';
      }
      if (text !== cleanText(item.comment)) changes.Comment = text;
      const common = (entry) => ({
        ...(type !== item.type ? typeChanges(entry, type) : {}),
        ...(withCategory && category && entry.categoryId !== category ? { CategoryID: category } : {}),
      });
      const together = similarBox.input.checked === true && type !== 'Refund'
        ? similar.filter((entry) => typeOptions(entry).includes(type) && (!manual.has(entry) || manualBox.input.checked === true) && Object.keys(common(entry)).length) : [];
      const list = [...(Object.keys(changes).length ? [change(item, changes)] : []), ...together.map((entry) => change(entry, common(entry), EDIT_REASON.SIMILAR))];
      const rule = ruleBox.input.checked === true && ruleFor() ? ruleOf(item, category) : null;
      if (!list.length && !rule) { view.close(); return; }
      save(view, {
        items: list, reason: EDIT_REASON.MANUAL, rule,
        message: !list.length ? '' : !together.length ? 'Операция сохранена'
          : type !== item.type ? `Тип «${typeLabel(type)}» у ${ofOperations(together.length + 1)}`
            : `Категория «${categoryLook(state().categories, category).text}» у ${ofOperations(together.length + 1)}`,
      });
    }
  }

  /** Счёт в карточке операции: скрытый не называется, у «Наличных» номера нет. */
  function accountText(item, labels) {
    const label = labels.get(item.accountKey) ?? DASH;
    if (hiddenAccounts(state().accounts).has(item.accountKey)) return HIDDEN_LABEL;
    if (item.account === DASH || isManualAccountRow(item.values)) return label;
    const full = `${item.bank}, ${item.account}`;
    return label === full || label.startsWith(`${item.bank} ··`) ? full : label.includes(full) ? label : `${label} (${full})`;
  }
  function originText(item) {
    if (isOpening(item.values)) return 'С этой даты считается остаток наличных. Доходом эта сумма не считается.';
    if (isDepositOpening(item.values)) return 'С этой даты считается остаток депозита. Доходом эта сумма не считается.';
    if (isDepositLeg(item.values)) return 'Запись создана приложением, когда вы связали перевод на карте с депозитом.';
    if (isDepositRow(item.values)) return 'Запись внесена вручную.';
    if (isCashLeg(item.values)) return 'Запись создана приложением, когда вы перевели снятие на «Наличные».';
    if (isCashRow(item.values)) return isLinked(item) ? 'Запись внесена вручную. Пока она связана с переводом, сумма и дата не меняются.' : 'Запись внесена вручную.';
    return 'Дата, сумма, счёт и описание взяты из выписки и не меняются.';
  }
  /** Снять связь. Зачисление на «Наличные» без своего снятия не учитывается. */
  const unlinkChanges = (entry) => ({ TransferID: '', ...(isLegRow(entry.values) ? { Status: 'Archived' } : {}) });

  /** Вторая сторона перевода: показать и снять связь или связать, если подходящая операция есть. */
  function transferBlock(item, readOnly, getView) {
    const { items, events, imports } = state();
    const box = make('div', 'ed-sec');
    box.append(make('h3', null, 'Вторая сторона'));
    if (isLinked(item)) {
      const other = items.find((entry) => entry !== item && cell(entry.values.TransferID) === cell(item.values.TransferID));
      box.append(make('p', null, other ? `${other.description}, ${other.dateText}, ${accountOf(other)}, ${other.amount?.text ?? DASH}` : 'Операции нет в таблице.'));
      if (!readOnly) {
        box.append(button('secondary', 'Снять связь', () => save(getView(), {
          items: [item, other].filter(Boolean).map((entry) => change(entry, unlinkChanges(entry))), reason: EDIT_REASON.UNLINK, message: 'Связь снята',
        })));
      }
      return box;
    }
    const toCash = !readOnly && cash.canMove(item);
    if (!readOnly && deposit.canMove(item)) {
      box.append(make('p', 'muted tiny', item.signed < 0 ? 'Если деньги ушли на ваш депозит, свяжите перевод с ним: остаток депозита вырастет.' : 'Если деньги пришли с вашего депозита, свяжите перевод с ним: остаток депозита уменьшится.'),
        button('secondary', item.signed < 0 ? 'Это на депозит' : 'Это с депозита', () => deposit.pick(item, (account) => deposit.move(getView(), item, account))));
    }
    const options = readOnly ? [] : pairFinder(usableItems(items, { events, imports }), events)(item, { all: true });
    if (toCash) {
      box.append(make('p', 'muted tiny', 'Если это снятие в банкомате, переведите его на «Наличные»: расходом станет то, что вы купите.'),
        button('secondary', 'Перевести на «Наличные»', () => cash.ensure(() => cash.move(getView(), item))));
    }
    box.append(make('p', 'muted tiny', options.length ? 'Есть подходящая операция на другом счёте.' : 'Не связана. Если загрузить выписку другого вашего счёта, приложение найдёт подходящую операцию.'));
    if (options.length) box.append(button('secondary', 'Выбрать и связать', () => pickPair(item, options, (other) => linkPair(getView(), item, other))));
    return box;
  }

  function notice(title, text) {
    const box = make('div', 'notice');
    box.append(make('b', null, title), make('p', null, text));
    return box;
  }

  function historyBlock(item, readOnly, getView) {
    const box = make('div', 'ed-sec');
    box.append(make('h3', null, 'История изменений'));
    const events = appliedEvents(item.values, eventsOf(item.id));
    if (!events.length) { box.append(make('p', 'muted tiny', 'Изменений не было.')); return box; }
    const list = make('ul', 'hist');
    const show = (field, value) => {
      if (field === 'CategoryID') return value ? categoryLook(state().categories, value).text : 'без категории';
      if (field === 'Status') return value === 'Archived' ? 'исключена' : 'учитывается';
      if (field === 'Type') return typeLabel(value).toLocaleLowerCase('ru');
      if (field === 'TransferID') return value ? 'связана' : 'не связана';
      if (field === 'RelatedTransactionID') return value ? state().items.find((entry) => entry.id === value)?.description ?? 'выбрана' : 'не выбрана';
      if (field === 'RelationshipStatus') return value === REVIEWED ? 'проверено' : 'не отмечено';
      if (field === 'Amount') return formatPlain(Number(value) || 0, item.currency);
      if (field === 'Date') return parseDate(value)?.text ?? DASH;
      return value ? `«${value}»` : 'пусто';
    };
    const seen = new Set();
    for (const event of events) {
      const row = make('li');
      const from = cell(event.OldValue);
      row.append(make('span', null, `${FIELD[event.Field]}: ${show(event.Field, from)} → ${show(event.Field, cell(event.NewValue))}`),
        make('small', null, `${timeText(event.ChangedAt)}, ${reasonText(event.Reason)}`));
      const latest = !seen.has(event.Field);
      seen.add(event.Field);
      // У учёта, типа и связей свои поля и кнопки в карточке; отмену второй раз не отменяем.
      if (latest && !readOnly && (event.Field === 'Comment' || (event.Field === 'CategoryID' && hasCategory(item))) && event.Reason !== EDIT_REASON.UNDO) {
        row.append(button('linkish', 'Вернуть прежнее', () => save(getView(), { items: [change(item, { [event.Field]: from })], reason: EDIT_REASON.UNDO, message: 'Прежнее значение возвращено', undoable: false })));
      }
      list.append(row);
    }
    box.append(list);
    return box;
  }

  // ---- действия с выбранными ----

  /** Какие операции можно менять и почему остальные пропускаем. */
  function split(list) {
    const usable = list.filter((item) => !item.archived && !blockOf(item) && !isAnyOpening(item.values));
    return { usable, skipped: list.length - usable.length };
  }
  const skippedNote = (count, why) => (count > 0 ? make('p', 'muted tiny', `Пропустим: ${count}. ${why}`) : null);
  const LOCKED = 'Они уже исключены, или их импорт не завершён.';

  function bulkCategory(list) {
    const { usable, skipped } = split(list);
    const expenses = usable.filter((item) => item.type === 'Expense');
    const target = expenses.length ? expenses : usable.filter((item) => item.type === 'Income');
    if (!target.length) { info('Категорию поставить нельзя', skipped === list.length ? LOCKED : 'У переводов и возвратов категории нет.'); return; }
    const type = target[0].type;
    const others = usable.length - target.length;
    pickCategory({
      title: `Категория для ${ofOperations(target.length)}`, type,
      onPick: (id) => {
        const name = categoryLook(state().categories, id).text;
        const changed = target.filter((item) => item.categoryId !== id);
        if (!changed.length) { info('Менять нечего', `Категория «${name}» уже стоит у всех выбранных.`); return; }
        const now = new Map();
        for (const item of changed) { const key = item.categoryId ? categoryLook(state().categories, item.categoryId).text : 'Без категории'; now.set(key, (now.get(key) ?? 0) + 1); }
        const manual = changed.filter(isManual).length;
        dialogs.open({
          title: `Изменить у ${ofOperations(changed.length)} на «${name}»?`,
          body: [
            ...[...now].map(([key, count]) => pair(`Сейчас «${key}»`, String(count))),
            manual ? make('p', 'muted tiny', `Из них ${manual} с категорией, поставленной вручную: они тоже изменятся.`) : null,
            skippedNote(others, type === 'Expense' ? 'У доходов свои категории, у переводов и возвратов категории нет.' : 'У переводов и возвратов категории нет.'),
            skippedNote(skipped, LOCKED),
          ],
          foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', `Изменить у ${changed.length}`, () => save(view, {
            items: changed.map((item) => change(item, { CategoryID: id })), reason: EDIT_REASON.MANUAL, message: `Категория «${name}» у ${ofOperations(changed.length)}`,
          }))],
        });
      },
    });
  }

  function bulkComment(list) {
    const { usable, skipped } = split(list);
    if (!usable.length) { info('Комментарий добавить нельзя', LOCKED); return; }
    const filled = usable.filter((item) => item.comment).length;
    const wrap = make('label', 'fieldset is-first');
    const field = make('input', 'field');
    field.type = 'text';
    field.placeholder = 'Например: отпуск в Шымкенте';
    field.setAttribute('maxlength', String(COMMENT_MAX));
    wrap.append(make('span', null, 'Комментарий'), field);
    const radio = (label, checked) => {
      const row = make('label', 'radio');
      const input = make('input');
      input.type = 'radio';
      input.name = 'comment-mode';
      input.checked = checked;
      row.append(input, make('span', null, label));
      return { row, input };
    };
    const add = radio('Добавить к существующему', true);
    const replace = radio('Заменить существующий', false);
    const choice = make('div', 'ed-choice');
    choice.setAttribute('role', 'radiogroup');
    choice.setAttribute('aria-label', 'Что сделать с прежним комментарием');
    choice.append(make('p', 'muted', `Комментарий уже есть у ${ofOperations(filled)}.`), add.row, replace.row);
    const submit = (view) => {
      const text = cleanText(field.value);
      if (!text) { view.say('Введите комментарий.'); field.focus?.(); return; }
      const next = usable.map((item) => ({ item, text: item.comment && replace.input.checked !== true ? `${item.comment}; ${text}` : text })).filter((entry) => entry.text !== entry.item.comment);
      if (next.some((entry) => entry.text.length > COMMENT_MAX)) { view.say(`Вместе с прежним получится длиннее ${COMMENT_MAX} знаков. Сократите текст или выберите «Заменить».`); return; }
      if (!next.length) { view.close(); return; }
      save(view, { items: next.map((entry) => change(entry.item, { Comment: entry.text })), reason: EDIT_REASON.MANUAL, message: `Комментарий сохранён у ${ofOperations(next.length)}` });
    };
    dialogs.open({
      title: `Комментарий для ${ofOperations(usable.length)}`,
      body: [wrap, filled ? choice : null, skippedNote(skipped, LOCKED)],
      foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', 'Сохранить', () => submit(view))],
      focus: () => field,
    });
  }

  function bulkType(list) {
    const { usable, skipped } = split(list);
    const free = usable.filter((item) => !isLinked(item) && typeOptions(item).length);
    const locked = list.length - free.length;
    if (!free.length) { info('Тип изменить нельзя', skipped === list.length ? LOCKED : 'Связанным переводам сначала нужно снять связь в карточке.'); return; }
    const debits = free.some((item) => item.signed < 0);
    const credits = free.some((item) => item.signed > 0);
    const plain = debits && credits ? 'Списания — расход, поступления — доход' : debits ? 'Расход' : 'Доход';
    const options = [['plain', plain, (item) => (item.values.Direction === 'Debit' ? 'Expense' : 'Income')], ['transfer', TYPE_NAMES.Transfer, () => 'Transfer']];
    let chosen = null;
    const note = make('p', 'muted tiny');
    const box = make('div');
    box.setAttribute('role', 'radiogroup');
    box.setAttribute('aria-label', 'Тип');
    const plan = () => free.map((item) => [item, chosen(item)]).filter(([item, type]) => type !== item.type);
    box.append(...options.map(([key, label, typeOf]) => {
      const row = make('label', 'radio');
      const input = make('input');
      input.type = 'radio';
      input.name = 'bulk-type';
      input.value = key;
      input.addEventListener('change', () => {
        chosen = typeOf;
        const lost = plan().filter(([item, type]) => item.categoryId && type === 'Transfer').length;
        note.textContent = lost ? `Категория снимется у ${ofOperations(lost)}: у переводов её нет.` : '';
      });
      row.append(input, make('span', null, label));
      return row;
    }));
    dialogs.open({
      title: `Тип для ${ofOperations(free.length)}`,
      body: [box, note, skippedNote(locked, 'Они исключены, связаны с переводом, или их импорт не завершён.')],
      foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', 'Изменить', () => {
        if (!chosen) { view.say('Выберите тип.'); return; }
        const next = plan();
        if (!next.length) { view.say('У выбранных операций этот тип уже стоит.'); return; }
        save(view, { items: next.map(([item, type]) => change(item, typeChanges(item, type))), reason: EDIT_REASON.MANUAL, message: `Тип изменён у ${ofOperations(next.length)}` });
      })],
    });
  }

  /** card — карточка, из которой исключают: закрывается вместе с подтверждением. */
  function exclude(list, card = null) {
    const { usable, skipped } = split(list);
    const free = usable.filter((item) => !cell(item.values.TransferID).trim());
    const linked = usable.length - free.length;
    if (!free.length) { info('Исключить нельзя', linked ? 'Операция связана с переводом. Сначала нужно снять связь.' : LOCKED); return; }
    dialogs.open({
      returnFocus: () => focusItem(free[0].id),
      title: `Исключить ${free.length} ${plural(free.length, 'операцию', 'операции', 'операций')}?`,
      body: [
        make('p', null, 'Из списка и подсчётов пропадёт, но строка в таблице останется. Вернуть можно через «Показать исключённые».'),
        skippedNote(linked, 'Связанные переводы не исключаются.'),
        skippedNote(skipped, LOCKED),
      ],
      foot: (view) => [button('secondary', 'Отмена', view.close), button('danger', 'Исключить', () => {
        card?.close();
        save(view, { items: free.map((item) => change(item, { Status: 'Archived' })), reason: EDIT_REASON.EXCLUDE, message: `Исключено: ${free.length}` });
      })],
    });
  }

  const cash = createCashForms({ dialogs, editor, state, save, pickCategory, categoryTag, newId, unlinkChanges });
  const deposit = createDepositForms({ dialogs, editor, state, save, newId, unlinkChanges });

  return Object.freeze({ cash, deposit, openCard, bulkCategory, bulkComment, bulkType, exclude, tag, categoryTag, save, change, linkPair, pickCategory, pickPurchase, canRule, ruleOf, ruleRow });
}
