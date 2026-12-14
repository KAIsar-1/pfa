/**
 * QUEUE-20 (W67, W68): строка лимита и форма «Новый лимит» / «Лимит». Нужны «Бюджетам», «Главной» и «Счетам».
 *
 * createBudgetForm({ dialogs, documentRef, edit, editor, book, openOperations }) -> { open, row, copy }
 *   edit — operation-editor.js: запись, повтор и «Отменить» общие для всех правок;
 *   book() — budgetBook: счета, месяцы и уже записанные лимиты.
 */
import { ALL_ACCOUNTS_CURRENCY, LIMIT_MAX, budgetKey, invertChanges } from '../js/budgets.js';
import { parseMoney } from '../js/cash-account.js';
import { inputMoney } from './cash-form.js';
import { barOf, createSvg } from './charts.js';
import { formatShort, monthTitle } from './operations-model.js';

const TONES = { '': 'tone-accent', near: 'tone-near', over: 'tone-bad' };
const sign = (currency) => (currency === 'KZT' ? '₸' : currency);

export function createBudgetForm({ dialogs, documentRef, edit, editor, book, openOperations = () => {} }) {
  const { make, button } = dialogs;
  const svg = createSvg(documentRef);

  /** Записать изменения лимитов; «Отменить» записывает обратные. */
  const store = (view, changes, message) => edit.save(view, {
    send: ({ operationId, now }) => editor.saveBudgets({ changes, operationId, now }), message,
    undo: (result) => ({ send: ({ operationId, now }) => editor.saveBudgets({ changes: invertChanges(result.changes), operationId, now }) }),
  });
  const copy = (budgets) => store(null, budgets.map((next) => ({ expected: null, next })), 'План скопирован');

  /** Лимит и факт одной кнопкой. onClick — открыть форму. */
  function row(item, onClick) {
    const money = (minor) => formatShort(minor, item.currency);
    const node = button('budget-row', undefined, onClick);
    node.setAttribute('aria-haspopup', 'dialog');
    const head = make('span', 'budget-head');
    const name = make('span', 'budget-name');
    name.append(edit.tag(item.look), ...(item.account ? [make('span', 'pill', item.account)] : []));
    const sum = make('span', 'budget-sum');
    sum.append(make('b', null, money(item.fact)), make('small', null, `${item.isCompared ? ' из ' : ' · общий лимит '}${money(item.limit)}`));
    head.append(name, sum);
    node.append(head);
    const note = make('span', 'budget-note');
    if (item.isCompared) {
      const left = item.limit - item.fact;
      const text = item.level === 'over' ? `Превышен на ${money(-left)}` : item.level === 'near' ? `Почти исчерпан, осталось ${money(left)}` : `Осталось ${money(left)}`;
      node.append(barOf(svg, item.fact / item.limit, TONES[item.level]));
      note.append(make('small', item.level === 'over' ? 'is-bad' : '', text), make('small', null, `${Math.round((item.fact / item.limit) * 100)}%`));
    } else note.append(make('small', null, `По всем счетам: ${money(item.total)}. Лимит по счетам не делится.`));
    node.append(note);
    return node;
  }

  /** budget — изменить лимит; иначе новый с тем, что уже известно. */
  function open({ budget = null, categoryId = '', accountId = '', month = null, returnFocus } = {}) {
    const { accounts, months, latest, labelOf } = book();
    const start = budget ?? { categoryId, accountId, month: month ?? latest };
    let category = start.categoryId;
    const currencyOf = (id) => (id ? accounts.find((view) => view.accountId === id)?.currency ?? budget?.currency ?? ALL_ACCOUNTS_CURRENCY : ALL_ACCOUNTS_CURRENCY);

    function field(label, node) {
      const wrap = make('label', 'fieldset');
      const title = make('span', null, label);
      wrap.append(title, node);
      return { wrap, title };
    }
    function select(options, value) {
      const node = make('select', 'field');
      node.replaceChildren(...options.map(([key, text]) => { const option = make('option', null, text); option.value = key; return option; }));
      node.value = value;
      return node;
    }
    // Категория выбирается тем же окном, что у операций: там же можно создать свою.
    const categoryWrap = make('div', 'fieldset is-first');
    const pick = button('field cat-field', undefined, () => edit.pickCategory({ title: 'Категория', type: 'Expense', current: category, onPick: (id) => { category = id; paint(); pick.focus?.(); } }));
    const paint = () => {
      const arrow = make('span', 'chev', '▾');
      arrow.setAttribute('aria-hidden', 'true');
      pick.replaceChildren(category ? edit.categoryTag(category) : make('span', 'muted', 'Выберите категорию'), arrow);
    };
    paint();
    categoryWrap.append(make('span', null, 'Категория'), pick);

    const list = [['', 'Все счета'], ...accounts.map((view) => [view.accountId, `${view.label}, ${view.currency}`])];
    if (start.accountId && !list.some(([key]) => key === start.accountId)) list.push([start.accountId, labelOf(start.accountId)]);
    const account = select(list, start.accountId);
    const monthIds = months.includes(start.month) ? months : [...months, start.month].sort();
    const when = select([...monthIds].reverse().map((id) => [id, monthTitle(id)]), start.month);
    const sum = make('input', 'field big');
    sum.type = 'text';
    sum.value = budget ? inputMoney(budget.limit) : '';
    sum.placeholder = 'Например: 80 000';
    sum.setAttribute('inputmode', 'decimal');
    sum.setAttribute('autocomplete', 'off');
    const limitField = field('', sum);
    const hint = make('p', 'muted tiny field-note');
    const update = () => {
      limitField.title.textContent = `Лимит на месяц, ${sign(currencyOf(account.value))}`;
      hint.textContent = account.value ? 'Считаются расходы только этого счёта. В общий итог плана такой лимит второй раз не входит.' : 'Считаются расходы со всех счетов в тенге.';
    };
    account.addEventListener('change', update);
    update();

    const wrong = (view, text, node) => { view.say(text); node.focus?.(); };
    const submit = (view) => {
      if (!category) { wrong(view, 'Выберите категорию.', pick); return; }
      const limit = parseMoney(sum.value);
      if (!limit || limit > LIMIT_MAX) { wrong(view, 'Введите сумму больше нуля, например 80 000.', sum); return; }
      const next = { month: when.value, categoryId: category, accountId: account.value, limit, currency: currencyOf(account.value) };
      const twin = book().budgets.find((other) => other.id !== budget?.id && budgetKey(other) === budgetKey(next));
      if (twin && (!budget || budgetKey(budget) !== budgetKey(next))) { wrong(view, `Такой лимит уже есть: ${formatShort(twin.limit, twin.currency)}. Откройте его и измените.`, sum); return; }
      if (budget && budgetKey(budget) === budgetKey(next) && budget.limit === limit && budget.currency === next.currency) { view.close(); return; }
      store(view, [budget ? { id: budget.id, expected: plain(budget), next } : { expected: null, next }], 'Лимит сохранён');
    };
    const facts = [];
    if (budget) {
      const link = make('a', 'btn secondary', 'Операции этой категории');
      link.setAttribute('href', '#operations');
      link.addEventListener('click', () => openOperations({ accounts: accounts.filter((view) => view.accountId === budget.accountId).map((view) => view.key), month: budget.month, type: 'Expense', category: budget.categoryId }));
      const row = make('div', 'btns');
      row.append(link);
      facts.push(row);
    }
    dialogs.open({
      title: budget ? 'Лимит' : 'Новый лимит', returnFocus, focus: () => (category ? sum : pick),
      body: [categoryWrap, field('Счёт', account).wrap, field('Месяц', when).wrap, limitField.wrap, hint, ...facts],
      foot: (view) => [
        budget ? button('danger', 'Удалить', () => store(view, [{ id: budget.id, expected: plain(budget), next: null }], 'Лимит удалён')) : button('secondary', 'Отмена', view.close),
        button('primary', 'Сохранить', () => submit(view)),
      ],
    });
  }
  const plain = ({ month, categoryId, accountId, limit, currency }) => ({ month, categoryId, accountId, limit, currency });

  return Object.freeze({ open, row, copy });
}
