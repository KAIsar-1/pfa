/**
 * QUEUE-16 (W42–W45): карточка операции, выбор категории и действия с выбранными.
 *
 * createOperationEditor({ dialogs, editor, state, onApplied, onCategories, onStale, focusItem, newId })
 *   editor — js/sheets-link.js: { edit, seedCategories, createCategory }; сети и входа модуль не знает.
 *   state() -> { items, categories, events, imports, labels } — то, что сейчас показано.
 *   onApplied(result) — записано; onCategories(rows) — лист Categories изменился; onStale() — список нужно перечитать.
 */
import { editBlock } from '../js/transaction-edit.js';
import { EDIT_REASON, appliedEvents, isManualCategory } from '../js/change-history.js';
import { DASH, categoryLook, fold, hasCategory, isEditable, ofOperations, plural, similarTo } from './operations-model.js';

const COMMENT_MAX = 500;
const NAME_MAX = 40;
const FIELD = { CategoryID: 'Категория', Comment: 'Комментарий', Status: 'Учёт' };
const REASON_TEXT = {
  [EDIT_REASON.MANUAL]: 'изменено вручную',
  [EDIT_REASON.SIMILAR]: 'вместе с похожими',
  [EDIT_REASON.EXCLUDE]: 'исключена вручную',
  [EDIT_REASON.RESTORE]: 'возвращена в учёт',
  [EDIT_REASON.UNDO]: 'возврат прежнего значения',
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

  /**
   * Записать и показать итог. view — окно, из которого начали, или null (отмена из уведомления).
   * Повтор отправляет то же действие с тем же ключом: двойных записей не будет.
   */
  function save(view, { items, reason, message, undoable = true }) {
    const attempt = { items, reason, operationId: newId(), now: new Date().toISOString() };
    const before = new Map(state().items.map((item) => [item.id, item.values]));
    const run = async () => {
      if (view?.isOpen()) view.busy('Сохраняем…');
      else dialogs.toast('Сохраняем…', { sticky: true });
      let result;
      try {
        result = await editor.edit(attempt);
      } catch (error) {
        showFailure(error);
        return;
      }
      onApplied(result);
      view?.close();
      const undo = undoable ? {
        label: 'Отменить',
        run: () => save(null, {
          items: items.map(({ transactionId, changes }) => ({
            transactionId, expectedUpdatedAt: result.changedAt,
            changes: Object.fromEntries(Object.keys(changes).map((field) => [field, cell(before.get(transactionId)?.[field])])),
          })),
          reason: EDIT_REASON.UNDO, message: 'Изменение отменено', undoable: false,
        }),
      } : null;
      dialogs.toast(message, { action: undo });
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
    run();
  }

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

  // ---- карточка операции ----

  function openCard(item) {
    const { items, categories, imports, labels } = state();
    const block = blockOf(item);
    const readOnly = item.archived || Boolean(block);
    const similar = hasCategory(item) && !readOnly ? similarTo(item, items).filter((entry) => !blockOf(entry)) : [];
    const manual = new Set(similar.filter(isManual));
    let category = item.categoryId;

    const body = [
      make('div', `ed-amount${item.amount?.kind === 'credit' ? ' is-credit' : ''}`, item.amount ? item.amount.text : DASH),
      make('div', 'ed-name', item.description),
    ];
    if (item.archived) body.push(notice('Исключена из учёта', block ? block.message : 'Строка хранится в таблице, но в итогах её нет.'));
    else if (block) body.push(notice('Сейчас изменить нельзя', block.message));

    const similarBox = checkRow(`Изменить и похожие: ${similar.length}`,
      `С тем же описанием и типом.${manual.size ? ` Из них ${manual.size} с категорией, поставленной вручную: их не трогаем.` : ''}`,
      (checked) => { manualBox.label.hidden = !checked; });
    const manualBox = checkRow(`Менять и поставленные вручную: ${manual.size}`);
    manualBox.label.className = 'check is-nested';
    manualBox.label.hidden = true;

    if (hasCategory(item)) {
      const wrap = make('div', 'fieldset');
      const pick = button('field cat-field', undefined, () => pickCategory({ title: 'Категория', type: item.type, current: category, onPick: (id) => { category = id; paint(); pick.focus?.(); } }));
      const paint = () => {
        const arrow = make('span', 'chev', '▾');
        arrow.setAttribute('aria-hidden', 'true');
        pick.replaceChildren(categoryTag(category), arrow);
      };
      pick.disabled = readOnly;
      paint();
      wrap.append(make('span', null, 'Категория'), pick);
      body.push(wrap);
      if (similar.length) body.push(similarBox.label);
      if (manual.size) body.push(manualBox.label);
    } else {
      body.push(make('p', 'muted tiny', item.type === 'Transfer' || item.type === 'Refund' ? 'У переводов и возвратов категории нет.' : 'Категория есть только у расходов и доходов.'));
    }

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
    facts.append(pair('Дата', item.dateText), pair('Счёт', item.account === DASH ? labels.get(item.accountKey) ?? DASH : `${item.bank}, ${item.account}`));
    if (source && cell(source.Filename)) facts.append(pair('Файл выписки', cell(source.Filename)));
    facts.append(make('p', 'muted tiny', 'Дата, сумма, счёт и описание взяты из выписки и не меняются.'));
    body.push(facts, historyBlock(item, readOnly, () => view));

    const view = dialogs.open({
      title: 'Операция', kind: 'side', body, returnFocus: () => focusItem(item.id),
      foot: () => {
        if (item.archived) {
          return block ? null : button('primary', 'Вернуть в учёт', () => save(view, { items: [change(item, { Status: 'Confirmed' })], reason: EDIT_REASON.RESTORE, message: 'Операция снова учитывается' }));
        }
        if (readOnly) return null;
        return [button('danger', 'Исключить из учёта', () => exclude([item], view)), button('primary', 'Сохранить', submit)];
      },
    });

    function submit() {
      const own = {};
      const text = cleanText(comment.value);
      if (category !== item.categoryId) own.CategoryID = category;
      if (text !== cleanText(item.comment)) own.Comment = text;
      const together = similarBox.input.checked === true && category
        ? similar.filter((entry) => entry.categoryId !== category && (!manual.has(entry) || manualBox.input.checked === true)) : [];
      const list = [...(Object.keys(own).length ? [change(item, own)] : []), ...together.map((entry) => change(entry, { CategoryID: category }, EDIT_REASON.SIMILAR))];
      if (!list.length) { view.close(); return; }
      save(view, {
        items: list, reason: EDIT_REASON.MANUAL,
        message: together.length ? `Категория «${categoryLook(state().categories, category).text}» у ${ofOperations(together.length + 1)}` : 'Операция сохранена',
      });
    }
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
      // «Исключить» и «Вернуть в учёт» — отдельные кнопки карточки; отмену второй раз не отменяем.
      if (latest && !readOnly && event.Field !== 'Status' && event.Reason !== EDIT_REASON.UNDO) {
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
    const usable = list.filter((item) => !item.archived && !blockOf(item));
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

  return Object.freeze({ openCard, bulkCategory, bulkComment, exclude, tag });
}
