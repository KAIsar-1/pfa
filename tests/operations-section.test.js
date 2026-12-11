import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { FakeEl, fakeDocument, textOf, hasClass, tick } from './fake-dom.js';
import { mountOperationsSection } from '../ui/operations-section.js';

const NBSP = '\u00A0';
const MINUS = '\u2212';
const DASH = '—';

const findAll = (node, predicate, acc = []) => {
  for (const child of node.children) {
    if (predicate(child)) acc.push(child);
    findAll(child, predicate, acc);
  }
  return acc;
};
const byClass = (node, name) => findAll(node, (n) => hasClass(n, name));
const buttons = (node) => findAll(node, (n) => n.tagName === 'button');
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const tx = (rowNumber, values = {}) => ({
  rowNumber,
  values: {
    Date: '2026-03-10', Description: 'Тестовый магазин', Amount: 125050,
    Currency: 'KZT', Direction: 'Debit', Type: 'Purchase', ...values,
  },
});
const ok = (...rows) => ({ rows });

function mount(loadTransactions) {
  const root = new FakeEl('div');
  const api = mountOperationsSection({ root, documentRef: fakeDocument(), loadTransactions });
  return { root, api };
}

const itemsOf = (root) => byClass(root, 'operation-item').map((li) => ({
  date: textOf(byClass(li, 'operation-date')[0]),
  amount: textOf(byClass(li, 'operation-amount')[0]),
  description: textOf(byClass(li, 'operation-desc')[0]),
  type: textOf(byClass(li, 'operation-type')[0]),
}));
const countText = (root) => {
  const el = byClass(root, 'operations-count')[0];
  return el.hidden ? null : el.textContent;
};
const stateOf = (root) => root.find((n) => hasClass(n, 'operations-state'));

test('сразу после монтирования показывает загрузку и вызывает loadTransactions один раз', async () => {
  const pending = deferred();
  let calls = 0;
  const { root } = mount(() => { calls += 1; return pending.promise; });
  assert.equal(calls, 1);
  const state = stateOf(root);
  assert.match(textOf(state), /Загрузка/);
  assert.equal(state.getAttribute('role'), 'status');
  assert.equal(itemsOf(root).length, 0);
  assert.equal(countText(root), null);
  pending.resolve(ok());
  await tick();
});

test('список: дата дд.мм.гггг, описание, сумма, тип и общее количество', async () => {
  const { root } = mount(async () => ok(tx(2)));
  await tick();
  assert.deepEqual(itemsOf(root), [{
    date: '10.03.2026',
    amount: `${MINUS}1${NBSP}250,50${NBSP}₸`,
    description: 'Тестовый магазин',
    type: 'Purchase',
  }]);
  assert.equal(countText(root), 'Всего операций: 1');
  assert.equal(stateOf(root), null);
});

test('суммы: знак по Direction, тиыны, разряды, ₸ для KZT и код для другой валюты', async () => {
  const cases = [
    [{ Direction: 'Credit', Amount: 500000 }, `+5${NBSP}000,00${NBSP}₸`, 'is-credit'],
    [{ Direction: 'Debit', Amount: 5 }, `${MINUS}0,05${NBSP}₸`, 'is-debit'],
    [{ Direction: 'Debit', Amount: 100 }, `${MINUS}1,00${NBSP}₸`, 'is-debit'],
    [{ Direction: 'Credit', Amount: 123456789 }, `+1${NBSP}234${NBSP}567,89${NBSP}₸`, 'is-credit'],
    [{ Direction: ' debit ', Amount: 1000, Currency: 'usd' }, `${MINUS}10,00${NBSP}USD`, 'is-debit'],
    [{ Direction: 'credit', Amount: 99, Currency: 'KZT' }, `+0,99${NBSP}₸`, 'is-credit'],
    [{ Direction: 'Debit', Amount: 0 }, `0,00${NBSP}₸`, 'is-zero'],
  ];
  for (const [values, expected, cls] of cases) {
    const { root } = mount(async () => ok(tx(2, values)));
    await tick();
    const amount = byClass(root, 'operation-amount')[0];
    assert.equal(amount.textContent, expected);
    assert.ok(hasClass(amount, cls), `${expected}: класс ${cls}`);
  }
});

test('сортировка: сначала новые по дате, затем по времени; без даты — в конце; вход не меняется', async () => {
  const input = [
    tx(2, { Date: '2026-01-05', Description: 'A' }),
    tx(3, { Date: '2026-03-10', Time: '09:00', Description: 'B' }),
    tx(4, { Date: '2026-03-10', Time: '18:30:15', Description: 'C' }),
    tx(5, { Date: 'не дата', Description: 'D' }),
    tx(6, { Date: '2026-03-10', Description: 'E' }),
  ];
  const { root } = mount(async () => ({ rows: input }));
  await tick();
  assert.deepEqual(itemsOf(root).map((i) => i.description), ['C', 'B', 'E', 'A', 'D']);
  assert.deepEqual(input.map((r) => r.rowNumber), [2, 3, 4, 5, 6]);
});

test('сортировка: при одинаковых дате и времени выше строка с большим rowNumber', async () => {
  const { root } = mount(async () => ok(
    tx(2, { Description: 'старая строка' }),
    tx(9, { Description: 'новая строка' }),
    tx(5, { Description: 'средняя строка' }),
  ));
  await tick();
  assert.deepEqual(itemsOf(root).map((i) => i.description), ['новая строка', 'средняя строка', 'старая строка']);
});

test('пусто: rows = [] показывает пустое состояние и нулевой счётчик', async () => {
  const { root } = mount(async () => ok());
  await tick();
  assert.match(textOf(stateOf(root)), /Операций пока нет/);
  assert.equal(itemsOf(root).length, 0);
  assert.equal(countText(root), 'Всего операций: 0');
});

test('ошибка: показывает сообщение и «Повторить», повтор загружает список', async () => {
  let calls = 0;
  const { root } = mount(async () => {
    calls += 1;
    if (calls === 1) throw new Error('сбой сети');
    return ok(tx(2));
  });
  await tick();
  const state = stateOf(root);
  assert.equal(state.getAttribute('role'), 'alert');
  assert.ok(hasClass(state, 'err'));
  assert.match(textOf(state), /Не удалось загрузить операции/);
  const [retry] = buttons(root);
  assert.equal(retry.textContent, 'Повторить');
  assert.equal(retry.type, 'button');
  assert.equal(countText(root), null);

  retry.click();
  assert.match(textOf(stateOf(root)), /Загрузка/);
  await tick();
  assert.equal(calls, 2);
  assert.equal(itemsOf(root).length, 1);
  assert.equal(buttons(root).length, 0);
});

test('ошибка повторяется: после второго сбоя кнопка «Повторить» снова доступна', async () => {
  let calls = 0;
  const { root } = mount(async () => { calls += 1; throw new Error('сбой'); });
  await tick();
  buttons(root)[0].click();
  await tick();
  assert.equal(calls, 2);
  assert.equal(buttons(root).length, 1);
});

test('текст ошибки не раскрывает детали исключения', async () => {
  const { root } = mount(async () => { throw new Error('внутренние-детали-123'); });
  await tick();
  assert.ok(!textOf(root).includes('внутренние-детали-123'));
});

test('синхронное исключение из loadTransactions тоже даёт состояние ошибки', async () => {
  const { root } = mount(() => { throw new Error('сразу'); });
  await tick();
  assert.equal(stateOf(root).getAttribute('role'), 'alert');
});

test('неверная форма ответа (нет rows) даёт состояние ошибки, а не падение', async () => {
  for (const response of [null, undefined, {}, { rows: 'x' }, { rows: {} }, 42]) {
    const { root } = mount(async () => response);
    await tick();
    assert.equal(stateOf(root).getAttribute('role'), 'alert', `ответ: ${JSON.stringify(response)}`);
    assert.equal(buttons(root).length, 1);
  }
});

test('мусорные строки не роняют страницу и показываются как «—»; считаются в общем количестве', async () => {
  const rows = [null, {}, { rowNumber: 1 }, { rowNumber: 2, values: null }, { rowNumber: 3, values: [] }, 'строка', 42];
  const { root } = mount(async () => ({ rows }));
  await tick();
  const items = itemsOf(root);
  assert.equal(items.length, 7);
  for (const item of items) {
    assert.deepEqual(item, { date: DASH, amount: DASH, description: DASH, type: DASH });
  }
  assert.equal(countText(root), 'Всего операций: 7');
});

test('пустые значения полей показываются как «—»', async () => {
  const { root } = mount(async () => ok(tx(2, { Date: '', Description: '   ', Amount: null, Type: null })));
  await tick();
  assert.deepEqual(itemsOf(root), [{ date: DASH, amount: DASH, description: DASH, type: DASH }]);
  assert.ok(hasClass(byClass(root, 'operation-desc')[0], 'is-missing'));
});

test('некорректная дата -> «—»; корректные границы календаря принимаются', async () => {
  const bad = ['', null, 20260310, '10.03.2026', '2026-13-01', '2026-00-10', '2026-02-29', '2026-04-31', '2026-3-1', '0000-01-01'];
  for (const Date of bad) {
    const { root } = mount(async () => ok(tx(2, { Date })));
    await tick();
    assert.equal(itemsOf(root)[0].date, DASH, `Date: ${JSON.stringify(Date)}`);
  }
  const good = [['2028-02-29', '29.02.2028'], ['2026-12-31', '31.12.2026'], [' 2026-01-01 ', '01.01.2026']];
  for (const [Date, expected] of good) {
    const { root } = mount(async () => ok(tx(2, { Date })));
    await tick();
    assert.equal(itemsOf(root)[0].date, expected);
  }
});

test('некорректная сумма, направление или валюта -> «—» вместо суммы', async () => {
  const bad = [
    { Amount: -100 }, { Amount: 1.5 }, { Amount: Number.NaN }, { Amount: Infinity },
    { Amount: '100' }, { Amount: null }, { Amount: undefined }, { Amount: Number.MAX_SAFE_INTEGER + 2 },
    { Direction: '' }, { Direction: 'Transfer' }, { Direction: null },
    { Currency: '' }, { Currency: 'T' }, { Currency: 'тенге' }, { Currency: 123 }, { Currency: 'KZTX' },
  ];
  for (const override of bad) {
    const { root } = mount(async () => ok(tx(2, override)));
    await tick();
    const [item] = itemsOf(root);
    assert.equal(item.amount, DASH, JSON.stringify(override));
    assert.equal(item.description, 'Тестовый магазин');
  }
});

test('тип: известные значения показываются по-русски', async () => {
  const labels = [
    ['Expense', 'Расход'], ['Income', 'Доход'], ['Transfer', 'Перевод'],
    ['Refund', 'Возврат'], ['CashWithdrawal', 'Наличные'], ['Investment', 'Инвестиция'],
  ];
  for (const [Type, expected] of labels) {
    const { root } = mount(async () => ok(tx(2, { Type })));
    await tick();
    assert.equal(itemsOf(root)[0].type, expected, Type);
    assert.ok(!hasClass(byClass(root, 'operation-type')[0], 'is-missing'));
  }
});

test('тип: пробелы по краям игнорируются, все шесть типов в одном списке', async () => {
  const { root } = mount(async () => ok(
    tx(2, { Type: ' Expense ' }), tx(3, { Type: 'Income' }), tx(4, { Type: 'Transfer' }),
    tx(5, { Type: 'Refund' }), tx(6, { Type: 'CashWithdrawal' }), tx(7, { Type: 'Investment' }),
  ));
  await tick();
  assert.deepEqual(itemsOf(root).map((i) => i.type).sort(),
    ['Возврат', 'Доход', 'Инвестиция', 'Наличные', 'Перевод', 'Расход']);
});

test('тип: неизвестное значение показывается как есть, в том числе служебные имена объектов', async () => {
  const unknown = ['Purchase', 'expense', 'EXPENSE', 'Расход', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'Other type'];
  for (const Type of unknown) {
    const { root } = mount(async () => ok(tx(2, { Type })));
    await tick();
    const [item] = itemsOf(root);
    assert.equal(item.type, Type, Type);
    assert.ok(!hasClass(byClass(root, 'operation-type')[0], 'is-missing'));
  }
});

test('тип: пустой или не строка -> «—»', async () => {
  for (const Type of [null, undefined, '', '   ', 5, {}, ['Expense']]) {
    const { root } = mount(async () => ok(tx(2, { Type })));
    await tick();
    assert.equal(itemsOf(root)[0].type, DASH, JSON.stringify(Type));
    assert.ok(hasClass(byClass(root, 'operation-type')[0], 'is-missing'));
  }
});

test('текст выводится как есть: разметка в описании не превращается в элементы', async () => {
  const hostile = '<img src=x onerror=alert(1)> & <b>жирный</b>';
  const { root } = mount(async () => ok(tx(2, { Description: hostile, Type: '<script>1</script>' })));
  await tick();
  const [item] = itemsOf(root);
  assert.equal(item.description, hostile);
  assert.equal(item.type, '<script>1</script>');
  assert.equal(findAll(root, (n) => ['img', 'b', 'script'].includes(n.tagName)).length, 0);
});

test('destroy(): удаляет раздел, поздний ответ ничего не рисует', async () => {
  const pending = deferred();
  const { root, api } = mount(() => pending.promise);
  api.destroy();
  assert.equal(root.children.length, 0);
  pending.resolve(ok(tx(2)));
  await tick();
  assert.equal(root.children.length, 0);
  assert.equal(findAll(root, () => true).length, 0);
});

test('destroy(): поздняя ошибка тоже ничего не рисует', async () => {
  const pending = deferred();
  const { root, api } = mount(() => pending.promise);
  api.destroy();
  pending.reject(new Error('поздно'));
  await tick();
  assert.equal(root.children.length, 0);
});

test('destroy() после показа списка убирает раздел; повторный destroy и reload после него безопасны', async () => {
  let calls = 0;
  const { root, api } = mount(async () => { calls += 1; return ok(tx(2)); });
  await tick();
  assert.equal(itemsOf(root).length, 1);
  api.destroy();
  assert.equal(root.children.length, 0);
  assert.doesNotThrow(() => api.destroy());
  await api.reload();
  assert.equal(calls, 1);
  assert.equal(root.children.length, 0);
});

test('destroy() во время повторной загрузки: кнопка «Повторить» из старого состояния ничего не делает', async () => {
  let calls = 0;
  const { root, api } = mount(async () => { calls += 1; throw new Error('сбой'); });
  await tick();
  const [retry] = buttons(root);
  api.destroy();
  retry.click();
  await tick();
  assert.equal(calls, 1);
  assert.equal(root.children.length, 0);
});

test('reload(): медленный старый ответ не перезаписывает новый', async () => {
  const first = deferred();
  const second = deferred();
  const queue = [first, second];
  const { root, api } = mount(() => queue.shift().promise);
  const reloading = api.reload();
  second.resolve(ok(tx(2, { Description: 'Новый ответ' })));
  await tick();
  first.resolve(ok(tx(1, { Description: 'Старый ответ' })));
  await tick();
  await reloading;
  assert.deepEqual(itemsOf(root).map((i) => i.description), ['Новый ответ']);
  assert.equal(countText(root), 'Всего операций: 1');
});

test('reload(): старый ответ, пришедший первым, не снимает состояние загрузки нового запроса', async () => {
  const first = deferred();
  const second = deferred();
  const queue = [first, second];
  const { root, api } = mount(() => queue.shift().promise);
  api.reload();
  first.resolve(ok(tx(1, { Description: 'Старый ответ' })));
  await tick();
  assert.match(textOf(stateOf(root)), /Загрузка/);
  assert.equal(itemsOf(root).length, 0);
  second.resolve(ok(tx(2, { Description: 'Новый ответ' })));
  await tick();
  assert.deepEqual(itemsOf(root).map((i) => i.description), ['Новый ответ']);
});

test('reload(): старая ошибка не заменяет новый успешный ответ и не прерывает загрузку', async () => {
  const first = deferred();
  const second = deferred();
  const queue = [first, second];
  const { root, api } = mount(() => queue.shift().promise);
  api.reload();
  first.reject(new Error('старый сбой'));
  await tick();
  assert.match(textOf(stateOf(root)), /Загрузка/);
  second.resolve(ok(tx(2, { Description: 'Новый ответ' })));
  await tick();
  assert.deepEqual(itemsOf(root).map((i) => i.description), ['Новый ответ']);
  assert.equal(buttons(root).length, 0);
  first.resolve(ok()); // повторное завершение уже отклонённого промиса ничего не меняет
  await tick();
  assert.equal(itemsOf(root).length, 1);
});

test('reload(): старый успех не заменяет новую ошибку', async () => {
  const first = deferred();
  const second = deferred();
  const queue = [first, second];
  const { root, api } = mount(() => queue.shift().promise);
  api.reload();
  second.reject(new Error('новый сбой'));
  await tick();
  first.resolve(ok(tx(1)));
  await tick();
  assert.equal(stateOf(root).getAttribute('role'), 'alert');
  assert.equal(itemsOf(root).length, 0);
});

test('reload() из состояния списка обновляет данные и счётчик; возвращённый промис выполняется', async () => {
  const data = [ok(tx(2, { Description: 'до' })), ok(tx(2, { Description: 'после' }), tx(3, { Description: 'ещё одна' }))];
  const { root, api } = mount(async () => data.shift());
  await tick();
  assert.equal(countText(root), 'Всего операций: 1');
  const reloading = api.reload();
  assert.equal(countText(root), null);
  await reloading;
  assert.equal(countText(root), 'Всего операций: 2');
  assert.equal(itemsOf(root).length, 2);
});

test('mountOperationsSection проверяет аргументы', () => {
  const doc = fakeDocument();
  const load = async () => ok();
  assert.throws(() => mountOperationsSection({ documentRef: doc, loadTransactions: load }), TypeError);
  assert.throws(() => mountOperationsSection({ root: {}, documentRef: doc, loadTransactions: load }), TypeError);
  assert.throws(() => mountOperationsSection({ root: new FakeEl('div'), documentRef: doc }), TypeError);
  assert.throws(() => mountOperationsSection({ root: new FakeEl('div'), documentRef: {}, loadTransactions: load }), TypeError);
});

test('исходник модуля не содержит запрещённых API', async () => {
  const source = await readFile(new URL('../ui/operations-section.js', import.meta.url), 'utf8');
  const forbidden = [
    /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\bconsole\b/,
    /localStorage/, /sessionStorage/, /indexedDB/i, /\bfetch\b/, /token/i, /\beval\b/, /new Function/,
  ];
  for (const pattern of forbidden) assert.ok(!pattern.test(source), `найдено: ${pattern}`);
});

test('css/operations.css: перенос длинных слов и нет фиксированной ширины от 300px (статическая проверка)', async () => {
  const css = await readFile(new URL('../css/operations.css', import.meta.url), 'utf8');
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.ok(!/(?<![\w-])(?:min-)?width:\s*\d{3,}px/.test(css), 'найдена фиксированная ширина');
  assert.ok(!/overflow-x:\s*(?:auto|scroll)/.test(css), 'горизонтальная прокрутка не нужна');
});

// ---- U1: шапка, таблица и подвал по макету пары А ----

test('U1: шапка — «06 / СПИСОК V1.0», h2 «Операции», подзаголовок и плашка «Только подтверждённые»; подвал из макета', async () => {
  const { root, api } = mount(async () => ok(tx(2)));
  await tick();
  const head = byClass(root, 'operations-head')[0];
  assert.ok(hasClass(head, 'section-head'));
  assert.equal(textOf(byClass(head, 'eyebrow')[0]), '06 / СПИСОК V1.0');
  assert.equal(textOf(head.find((n) => n.tagName === 'h2')), 'Операции');
  assert.equal(textOf(byClass(head, 'operations-subtitle')[0]), 'Минимальный список подтверждённых операций');
  const pill = byClass(head, 'pill')[0];
  assert.ok(hasClass(pill, 'good'));
  assert.equal(textOf(pill), 'Только подтверждённые');
  assert.equal(textOf(byClass(root, 'operations-footnote')[0]), 'Здесь только подтверждённые операции. Черновики и строки предпросмотра в список не попадают.');
  api.destroy();
});

test('U1: таблица — region с подписью, caption, колонки «Дата, Банк, Счёт, Описание, Тип, Сумма», подсказка про прокрутку', async () => {
  const { root, api } = mount(async () => ok(tx(2, { Bank: 'Kaspi', AccountID: 'acc-test', Type: 'Expense' })));
  await tick();
  const region = byClass(root, 'table-wrap')[0];
  assert.equal(region.attrs.role, 'region');
  assert.equal(region.attrs.tabindex, '0');
  assert.equal(region.attrs['aria-label'], 'Подтверждённые операции');
  const table = region.find((n) => n.tagName === 'table');
  const caption = table.find((n) => n.tagName === 'caption');
  assert.equal(textOf(caption), 'Подтверждённые операции');
  assert.ok(hasClass(caption, 'sr-only'));
  const heads = findAll(table, (n) => n.tagName === 'th');
  assert.deepEqual(heads.map(textOf), ['Дата', 'Банк', 'Счёт', 'Описание', 'Тип', 'Сумма']);
  assert.ok(heads.every((th) => th.attrs.scope === 'col'));
  const [row] = byClass(root, 'operation-item');
  assert.equal(row.tagName, 'tr');
  assert.deepEqual(row.children.map(textOf), ['10.03.2026', 'Kaspi', 'acc-test', 'Тестовый магазин', 'Расход', `${MINUS}1${NBSP}250,50${NBSP}₸`]);
  assert.equal(textOf(byClass(root, 'scroll-hint')[0]), 'Таблицу можно прокрутить вправо.');
  api.destroy();
});

test('U1: банк и счёт — пусто даёт «—»; счёт из одних цифр, пришедший числом, показывается как есть', async () => {
  const { root, api } = mount(async () => ok(tx(2, { Bank: '  ', AccountID: 12345 }), tx(3, { Bank: undefined, AccountID: '' })));
  await tick();
  const cells = byClass(root, 'operation-item').map((row) => [textOf(byClass(row, 'operation-bank')[0]), textOf(byClass(row, 'operation-account')[0])]);
  assert.deepEqual(cells, [[DASH, DASH], [DASH, '12345']]);
  assert.ok(hasClass(byClass(root, 'operation-bank')[0], 'is-missing'));
  api.destroy();
});