/**
 * QUEUE-18 (W56, W57): формы «Наличных» — создание счёта, трата, перевод снятия. Живут внутри operation-editor.js.
 *
 * save, pickCategory, categoryTag — из operation-editor.js: запись, повтор и «Отменить» общие для всех правок.
 * Ключ траты создаётся при открытии формы, поэтому двойное нажатие и повтор второй траты не создают.
 */
import { EDIT_REASON, REVIEWED } from '../js/change-history.js';
import { pairTransferId } from '../js/transaction-edit.js';
import {
  AMOUNT_LIMIT, CASH_BANK, CASH_ACCOUNT_ID, CASH_CURRENCY, CASH_KEY, DEFAULT_SPENDING, DESCRIPTION_LIMIT, LEG_PREFIX, SPENDING_PREFIX,
  cashBalance, isAnyOpening, isCashRow, isDay, isManualAccountRow, isOpening, parseMoney,
} from '../js/cash-account.js';
import { isDepositRow } from '../js/deposit-account.js';
import { categoryLook, formatPlain, hiddenAccounts, isLinked, parseDate } from './operations-model.js';

const cell = (value) => (value == null ? '' : String(value));
const cleanText = (value) => cell(value).replace(/\s+/g, ' ').trim();
const money = (minor) => formatPlain(minor, CASH_CURRENCY);
/** Сегодня по часам устройства: YYYY-MM-DD. */
export function todayOf(date = new Date()) {
  const two = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}
/** 250050 -> «2500,50» для поля ввода. */
export const inputMoney = (minor) => `${Math.floor(minor / 100)}${minor % 100 ? `,${String(minor % 100).padStart(2, '0')}` : ''}`;

export function createCashForms({ dialogs, editor, state, save, pickCategory, categoryTag, newId, unlinkChanges, today = todayOf }) {
  const { make, button } = dialogs;
  const dayText = (value) => parseDate(value)?.text ?? cell(value);
  const balance = () => cashBalance(state().items.map((item) => item.values));
  const openingDay = () => cell(balance().opening?.Date);

  function field(label, className, value = '') {
    const wrap = make('label', 'fieldset');
    const input = make('input', className);
    input.type = 'text';
    input.value = value;
    wrap.append(make('span', null, label), input);
    return { wrap, input };
  }
  function moneyField(label, value = '') {
    const result = field(label, 'field big', value);
    result.input.setAttribute('inputmode', 'decimal');
    result.input.setAttribute('autocomplete', 'off');
    result.input.placeholder = '0';
    return result;
  }
  function dayField(label, value) {
    const result = field(label, 'field', value);
    result.input.type = 'date';
    result.input.value = value;
    result.input.setAttribute('max', today());
    return result;
  }
  /** Сказать, что не так, и вернуть фокус в поле. Всегда null: проверка не прошла. */
  function wrong(view, text, node) {
    view.say(text);
    node.focus?.();
    return null;
  }
  function readMoney(view, input, { zero = false } = {}) {
    const minor = parseMoney(input.value);
    if (minor === null || minor > AMOUNT_LIMIT || (minor === 0 && !zero)) return wrong(view, zero ? 'Введите сумму, например 2 500. Если наличных нет, введите 0.' : 'Введите сумму больше нуля, например 2 500.', input);
    return minor;
  }
  function readDay(view, input) {
    return isDay(input.value) && input.value <= today() ? input.value : wrong(view, 'Выберите дату не позже сегодняшней.', input);
  }

  // ---- счёт «Наличные» ----

  /** Выполнить next, когда счёт «Наличные» есть и виден. Иначе сначала предложить создать или показать его. */
  function ensure(next) {
    if (!balance().exists) { createAccount({ after: next }); return; }
    if (!hiddenAccounts(state().accounts).has(CASH_KEY)) { next(); return; }
    dialogs.open({
      title: 'Счёт «Наличные» скрыт', body: make('p', null, 'Чтобы записывать на него деньги, нужно снова его показать.'),
      foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', 'Показать счёт', () => {
        const row = state().accounts.find((entry) => entry.Bank === CASH_BANK && cell(entry.AccountID) === CASH_ACCOUNT_ID);
        const name = cell(row?.AccountName);
        save(view, {
          send: ({ operationId, now }) => editor.saveAccount({ account: { bank: CASH_BANK, accountId: CASH_ACCOUNT_ID, currency: CASH_CURRENCY }, expected: { name, active: false }, next: { name: name.trim(), active: true }, operationId, now }),
          message: 'Счёт снова показан', after: next,
        });
      })],
    });
  }

  function createAccount({ after = null, returnFocus } = {}) {
    const sum = moneyField('Сколько наличных у вас сейчас, ₸');
    const submit = (view) => {
      const openingMinor = readMoney(view, sum.input, { zero: true });
      if (openingMinor === null) return;
      save(view, {
        send: ({ operationId, now }) => editor.createCashAccount({ openingMinor, date: today(), operationId, now }),
        message: 'Счёт «Наличные» создан', after,
      });
    };
    dialogs.open({
      title: 'Счёт «Наличные»', returnFocus, focus: () => sum.input,
      body: [
        make('p', null, 'Здесь будут снятия с карты и ваши траты наличными.'), sum.wrap,
        make('p', 'muted tiny field-note', 'Это остаток на начало, доходом он не считается. Дальше остаток меняют операции с сегодняшней датой и позже. Сумму и дату можно поправить в «Счетах».'),
      ],
      foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', 'Создать счёт', () => submit(view))],
    });
  }

  // ---- трата ----

  const spend = (options = {}) => ensure(() => openSpending(options));

  function openSpending({ returnFocus, date = today(), said = '' } = {}) {
    const spendingId = SPENDING_PREFIX + newId();
    let category = '';
    const sum = moneyField('Сумма, ₸');
    const hint = make('p', 'muted tiny field-note');
    hint.setAttribute('aria-live', 'polite');
    const day = dayField('Дата', date);
    const about = field('На что (необязательно)', 'field');
    about.input.placeholder = 'Например: базар';
    about.input.setAttribute('maxlength', String(DESCRIPTION_LIMIT));
    const { wrap: categoryWrap, pick } = categoryField();

    function categoryField() {
      const wrap = make('div', 'fieldset');
      const node = button('field cat-field', undefined, () => pickCategory({ title: 'Категория', type: 'Expense', current: category, onPick: (id) => { category = id; paint(); node.focus?.(); } }));
      const paint = () => {
        const arrow = make('span', 'chev', '▾');
        arrow.setAttribute('aria-hidden', 'true');
        node.replaceChildren(category ? categoryTag(category) : make('span', 'muted', 'Выберите категорию'), arrow);
      };
      paint();
      wrap.append(make('span', null, 'Категория'), node);
      return { wrap, pick: node };
    }
    const update = () => {
      const { minor } = balance();
      const value = parseMoney(sum.input.value);
      hint.className = 'muted tiny field-note';
      if (isDay(day.input.value) && day.input.value < openingDay()) hint.textContent = `Трата войдёт в расходы, но остаток не изменит: он считается с ${dayText(openingDay())}.`;
      else if (!value) hint.textContent = `Сейчас наличных: ${money(minor)}.`;
      else if (value > minor) {
        hint.className = 'tiny field-note item-warn';
        hint.textContent = `Сейчас наличных: ${money(minor)}. Сохранить можно, но остаток станет ${money(minor - value)}: возможно, не записано снятие.`;
      } else hint.textContent = `Останется наличных: ${money(minor - value)}.`;
    };
    sum.input.addEventListener('input', update);
    day.input.addEventListener('input', update);
    day.input.addEventListener('change', update);
    update();

    const submit = (view, more) => {
      const amountMinor = readMoney(view, sum.input);
      if (amountMinor === null) return;
      if (!category) { wrong(view, 'Выберите категорию.', pick); return; }
      const spentOn = readDay(view, day.input);
      if (!spentOn) return;
      const text = `Записано: ${money(amountMinor)}, ${categoryLook(state().categories, category).text}`;
      save(view, {
        send: ({ operationId, now }) => editor.addSpending({ spendingId, amountMinor, date: spentOn, categoryId: category, description: cleanText(about.input.value) || DEFAULT_SPENDING, operationId, now }),
        // Окно следующей траты закрывает уведомление, поэтому итог виден в нём самом.
        message: more ? '' : text,
        undo: (result) => ({ items: [{ transactionId: spendingId, expectedUpdatedAt: result.changedAt, changes: { Status: 'Archived' } }], reason: EDIT_REASON.EXCLUDE, message: 'Трата исключена из учёта' }),
        after: more ? () => openSpending({ returnFocus, date: spentOn, said: text }) : null,
      });
    };
    const view = dialogs.open({
      title: 'Трата наличными', returnFocus, focus: () => sum.input, body: [sum.wrap, hint, categoryWrap, day.wrap, about.wrap],
      foot: (own) => [button('secondary', 'Сохранить и добавить ещё', () => submit(own, true)), button('primary', 'Сохранить', () => submit(own, false))],
    });
    if (said) view.say(said);
  }

  // ---- поля строк, внесённых вручную, в карточке операции ----

  /** read(view) — изменённые поля или null, если значение неверно (сообщение уже показано). */
  function manualFields(item) {
    const opening = isAnyOpening(item.values);
    const sum = moneyField('Сумма, ₸', inputMoney(Math.abs(item.signed ?? 0)));
    const day = dayField(opening ? 'Считать остаток с даты' : 'Дата', cell(item.values.Date));
    // У записей депозита описание задаёт приложение.
    const about = opening || isDepositRow(item.values) ? null : field('На что', 'field', item.description === DEFAULT_SPENDING ? '' : cell(item.values.Description));
    if (about) {
      about.input.placeholder = 'Например: базар';
      about.input.setAttribute('maxlength', String(DESCRIPTION_LIMIT));
    }
    return {
      nodes: [sum.wrap, day.wrap, about?.wrap].filter(Boolean),
      read(view) {
        const minor = readMoney(view, sum.input, { zero: opening });
        if (minor === null) return null;
        const date = readDay(view, day.input);
        if (!date) return null;
        const next = { Amount: String(minor), Date: date, ...(about ? { Description: cleanText(about.input.value) || DEFAULT_SPENDING } : {}) };
        return Object.fromEntries(Object.entries(next).filter(([key, value]) => cell(item.values[key]) !== value));
      },
    };
  }

  // ---- снятие ----

  /** Списание, которое может быть снятием: перевод с карты в тенге без второй стороны. */
  const canMove = (item) => item.type === 'Transfer' && item.signed < 0 && item.currency === CASH_CURRENCY && !isLinked(item) && !isManualAccountRow(item.values);

  /** Создать зачисление на «Наличные» и связать его со снятием. Счёт уже есть: вызывать через ensure. */
  function move(view, item) {
    const since = openingDay();
    const day = cell(item.values.Date);
    const note = day < since ? ` Остаток не изменился: он считается с ${dayText(since)}.`
      : day === since ? ' Снятие в тот же день, с которого считается остаток. Если эти деньги уже вошли в остаток на начало, уменьшите его в «Счетах».' : '';
    const legId = LEG_PREFIX + item.id;
    const reviewed = cell(item.values.RelationshipStatus) === REVIEWED;
    return save(view, {
      send: ({ operationId, now }) => editor.moveToCash({ transactionId: item.id, expectedUpdatedAt: item.values.UpdatedAt, operationId, now }),
      message: `Снятие переведено на «Наличные».${note}`,
      undo(result) {
        const leg = result.transactions.find((values) => cell(values.TransactionID) === legId);
        if (!leg || cell(leg.TransferID) !== pairTransferId(item.id, legId)) return null;
        return { items: [
          { transactionId: item.id, expectedUpdatedAt: result.changedAt, changes: { TransferID: '', ...(reviewed ? { RelationshipStatus: REVIEWED } : {}) } },
          { transactionId: legId, expectedUpdatedAt: result.changedAt, changes: unlinkChanges({ values: leg }) },
        ] };
      },
    });
  }

  return Object.freeze({ ensure, createAccount, spend, manualFields, canMove, move, balance });
}
