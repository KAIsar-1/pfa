/**
 * Депозиты без выписок (решение владельца 16.12.2026): создать депозит, внести проценты, поправить остаток,
 * связать перевод на карте с депозитом. Живёт внутри operation-editor.js, как формы «Наличных».
 *
 * save — из operation-editor.js: запись, повтор и «Отменить» общие для всех правок.
 * Ключ новой строки создаётся при открытии формы, поэтому двойное нажатие второй строки не создаёт.
 */
import { EDIT_REASON, REVIEWED } from '../js/change-history.js';
import { pairTransferId } from '../js/transaction-edit.js';
import { AMOUNT_LIMIT, CASH_BANK, isDay, isManualAccountRow, parseMoney } from '../js/cash-account.js';
import { DEPOSIT_CURRENCY, DEPOSIT_PREFIX, depositBalance, depositsOf, inLegId, outLegId } from '../js/deposit-account.js';
import { DASH, accountLabels, formatPlain, isLinked, parseDate } from './operations-model.js';
import { inputMoney, todayOf } from './cash-form.js';

const cell = (value) => (value == null ? '' : String(value));
const cleanText = (value) => cell(value).replace(/\s+/g, ' ').trim();
const money = (minor) => formatPlain(minor, DEPOSIT_CURRENCY);
const fold = (value) => cleanText(value).toLocaleLowerCase('ru');
const hex = (id) => cell(id).replace(/[^0-9a-f]/gi, '').toLowerCase();
const BANK_LIMIT = 40;
const NAME_LIMIT = 60;

export function createDepositForms({ dialogs, editor, state, save, newId, unlinkChanges, today = todayOf }) {
  const { make, button } = dialogs;
  const rows = () => state().items.map((item) => item.values);
  const dayText = (value) => parseDate(value)?.text ?? cell(value);

  /** Депозиты с названиями: [{ bank, accountId, key, label, minor }]. */
  function list() {
    const values = rows();
    const deposits = depositsOf(values);
    const labels = accountLabels(deposits.map((entry) => ({ bank: entry.bank, account: entry.accountId, accountKey: entry.key })), state().accounts, { reveal: true });
    return deposits.map((entry) => ({ ...entry, label: labels.get(entry.key) ?? `Депозит ${entry.bank}`, minor: depositBalance(values, entry.bank, entry.accountId).minor }));
  }

  function field(label, value = '', type = 'text') {
    const wrap = make('label', 'fieldset');
    const input = make('input', 'field');
    input.type = type;
    input.value = value;
    wrap.append(make('span', null, label), input);
    return { wrap, input };
  }
  function moneyField(label, value = '') {
    const result = field(label, value);
    result.input.className = 'field big';
    result.input.setAttribute('inputmode', 'decimal');
    result.input.setAttribute('autocomplete', 'off');
    result.input.placeholder = '0';
    return result;
  }
  function dayField(label, value = today()) {
    const result = field(label, value, 'date');
    result.input.setAttribute('max', today());
    return result;
  }
  function wrong(view, text, node) {
    view.say(text);
    node.focus?.();
    return null;
  }
  function readMoney(view, input, { zero = false } = {}) {
    const minor = parseMoney(input.value);
    if (minor === null || minor > AMOUNT_LIMIT || (minor === 0 && !zero)) return wrong(view, zero ? 'Введите сумму, например 500 000. Если денег нет, введите 0.' : 'Введите сумму больше нуля, например 5 000.', input);
    return minor;
  }
  const readDay = (view, input) => (isDay(input.value) && input.value <= today() ? input.value : wrong(view, 'Выберите дату не позже сегодняшней.', input));

  // ---- новый депозит ----

  function create({ returnFocus } = {}) {
    const accountId = DEPOSIT_PREFIX + hex(newId()).slice(0, 8);
    const banks = [...new Set(state().items.map((item) => cell(item.values.Bank).trim()))].filter((bank) => bank && bank !== CASH_BANK && bank !== DASH).sort((a, b) => a.localeCompare(b, 'ru'));
    const bank = field('Банк');
    bank.input.setAttribute('maxlength', String(BANK_LIMIT));
    bank.input.placeholder = banks[0] ? `Например, ${banks[0]}` : 'Например, Halyk';
    const options = make('div', 'btns');
    for (const name of banks) options.append(button('secondary', name, () => { bank.input.value = name; syncName(); name && sum.input.focus?.(); }));
    const name = field('Название');
    name.input.setAttribute('maxlength', String(NAME_LIMIT));
    let named = false;
    name.input.addEventListener('input', () => { named = true; });
    const syncName = () => { if (!named) name.input.value = cleanText(bank.input.value) ? `Депозит ${cleanText(bank.input.value)}` : ''; };
    bank.input.addEventListener('input', syncName);
    const sum = moneyField('Сколько на депозите сейчас, ₸');
    const day = dayField('На какую дату');
    const submit = (view) => {
      const bankName = cleanText(bank.input.value);
      if (!bankName) { wrong(view, 'Укажите банк депозита.', bank.input); return; }
      const title = cleanText(name.input.value) || `Депозит ${bankName}`;
      if (list().some((entry) => fold(entry.label) === fold(title)) || fold(title) === fold(CASH_BANK)) { wrong(view, 'Счёт с таким названием уже есть.', name.input); return; }
      const openingMinor = readMoney(view, sum.input, { zero: true });
      if (openingMinor === null) return;
      const date = readDay(view, day.input);
      if (!date) return;
      save(view, {
        send: ({ operationId, now }) => editor.createDepositAccount({ account: { bank: bankName, accountId }, name: title, openingMinor, date, operationId, now }),
        message: `Депозит «${title}» создан`,
      });
    };
    dialogs.open({
      title: 'Новый депозит', returnFocus, focus: () => bank.input,
      body: [
        bank.wrap, ...(banks.length ? [options] : []), name.wrap, sum.wrap, day.wrap,
        make('p', 'muted tiny field-note', 'Это остаток на начало, доходом он не считается. Дальше остаток меняют переводы с карты на депозит и обратно, а ещё проценты, которые вы внесёте.'),
      ],
      foot: (view) => [button('secondary', 'Отмена', view.close), button('primary', 'Создать депозит', () => submit(view))],
    });
  }

  // ---- проценты и остаток ----

  const accountOf = (view) => ({ bank: view.bank, accountId: view.accountId });
  const undoEntry = (entryId, message) => (result) => ({ items: [{ transactionId: entryId, expectedUpdatedAt: result.changedAt, changes: { Status: 'Archived' } }], reason: EDIT_REASON.EXCLUDE, message });

  function interest(view, { returnFocus } = {}) {
    const entryId = `${view.accountId}-int-${newId()}`;
    const sum = moneyField('Сколько начислил банк, ₸');
    const day = dayField('Дата');
    const submit = (own) => {
      const amountMinor = readMoney(own, sum.input);
      if (amountMinor === null) return;
      const date = readDay(own, day.input);
      if (!date) return;
      save(own, {
        send: ({ operationId, now }) => editor.addDepositEntry({ account: accountOf(view), entryId, kind: 'interest', amountMinor, date, operationId, now }),
        message: `Проценты записаны: ${money(amountMinor)}`, undo: undoEntry(entryId, 'Проценты исключены из учёта'),
      });
    };
    dialogs.open({
      title: `Проценты: ${view.label}`, returnFocus, focus: () => sum.input,
      body: [sum.wrap, day.wrap, make('p', 'muted tiny field-note', 'Проценты — это доход. Остаток депозита вырастет на эту сумму.')],
      foot: (own) => [button('secondary', 'Отмена', own.close), button('primary', 'Записать', () => submit(own))],
    });
  }

  /** Остаток по приложению банка: разница записывается процентами (больше) или корректировкой (меньше). */
  function setBalance(view, { returnFocus } = {}) {
    const ids = { interest: `${view.accountId}-int-${newId()}`, adjust: `${view.accountId}-adj-${newId()}` };
    const current = view.balance.minor ?? 0;
    const sum = moneyField('Сколько на депозите сейчас, ₸', inputMoney(Math.max(0, current)));
    const day = dayField('На какую дату');
    const hint = make('p', 'muted tiny field-note');
    hint.setAttribute('aria-live', 'polite');
    const update = () => {
      const value = parseMoney(sum.input.value);
      if (value === null) hint.textContent = `Сейчас по записям: ${money(current)}.`;
      else if (value === current) hint.textContent = 'Совпадает с записями, ничего записывать не нужно.';
      else if (value > current) hint.textContent = `Больше на ${money(value - current)}: разница запишется как проценты (доход).`;
      else hint.textContent = `Меньше на ${money(current - value)}: разница запишется как корректировка. Это не расход. Если деньги ушли на карту, лучше свяжите тот перевод с депозитом.`;
    };
    sum.input.addEventListener('input', update);
    update();
    const submit = (own) => {
      const value = readMoney(own, sum.input, { zero: true });
      if (value === null) return;
      const date = readDay(own, day.input);
      if (!date) return;
      if (value === current) { own.close(); return; }
      const kind = value > current ? 'interest' : 'adjust';
      const amountMinor = Math.abs(value - current);
      save(own, {
        send: ({ operationId, now }) => editor.addDepositEntry({ account: accountOf(view), entryId: ids[kind], kind, amountMinor, date, operationId, now }),
        message: kind === 'interest' ? `Остаток обновлён, проценты: ${money(amountMinor)}` : `Остаток обновлён, корректировка: −${money(amountMinor)}`,
        undo: undoEntry(ids[kind], 'Изменение остатка отменено'),
      });
    };
    dialogs.open({
      title: `Остаток: ${view.label}`, returnFocus, focus: () => sum.input,
      body: [sum.wrap, hint, day.wrap],
      foot: (own) => [button('secondary', 'Отмена', own.close), button('primary', 'Сохранить', () => submit(own))],
    });
  }

  // ---- перевод между картой и депозитом ----

  /** Перевод на карте без второй стороны, который может быть переводом на депозит или с него. */
  const canMove = (item) => item.type === 'Transfer' && item.signed !== null && item.signed !== 0 && item.currency === DEPOSIT_CURRENCY && !isLinked(item)
    && !isManualAccountRow(item.values) && cell(item.values.ImportID) !== '' && depositsOf(rows()).length > 0;

  /** Выбрать депозит. suggested — ключ депозита, который предложить первым. */
  function pick(item, then, suggested = '') {
    const deposits = list();
    if (deposits.length === 1) { then(deposits[0]); return; }
    const ordered = [...deposits].sort((a, b) => Number(b.key === suggested) - Number(a.key === suggested));
    dialogs.open({
      title: item.signed < 0 ? 'На какой депозит?' : 'С какого депозита?',
      body: [make('p', 'muted', `${item.description}, ${item.amount?.text ?? ''}`)],
      foot: (view) => [button('secondary', 'Отмена', view.close), ...ordered.map((entry) => button(entry.key === suggested ? 'primary' : 'secondary', entry.label, () => { view.close(); then(entry); }))],
    });
  }

  /** Создать сторону депозита и связать её с операцией на карте. */
  function move(view, item, account) {
    const toDeposit = item.signed < 0;
    const legId = toDeposit ? inLegId(account.accountId, item.id) : outLegId(account.accountId, item.id);
    const transferId = toDeposit ? pairTransferId(item.id, legId) : pairTransferId(legId, item.id);
    const reviewed = cell(item.values.RelationshipStatus) === REVIEWED;
    const since = cell(depositBalance(rows(), account.bank, account.accountId).opening?.Date);
    const day = cell(item.values.Date);
    const note = day < since ? ` Остаток депозита не изменился: он считается с ${dayText(since)}.` : '';
    return save(view, {
      send: ({ operationId, now }) => editor.moveToDeposit({ account: { bank: account.bank, accountId: account.accountId }, transactionId: item.id, expectedUpdatedAt: item.values.UpdatedAt, operationId, now }),
      message: `${toDeposit ? 'Перевод на' : 'Перевод с'} «${account.label}» записан.${note}`,
      undo(result) {
        const leg = result.transactions.find((values) => cell(values.TransactionID) === legId);
        if (!leg || cell(leg.TransferID) !== transferId) return null;
        return { items: [
          { transactionId: item.id, expectedUpdatedAt: result.changedAt, changes: { TransferID: '', ...(reviewed ? { RelationshipStatus: REVIEWED } : {}) } },
          { transactionId: legId, expectedUpdatedAt: result.changedAt, changes: unlinkChanges({ values: leg }) },
        ] };
      },
    });
  }

  return Object.freeze({ list, create, interest, setBalance, canMove, pick, move });
}
