// QUEUE-16 (W41): поиск, фильтры, сортировка, итоги. Данные выдуманы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountLabels, cardEndings, categoryView, findItems, similarTo, sumText, toItem, totalsOf, DEFAULT_FILTERS, ofOperations, plural } from '../ui/operations-model.js';

let row = 1;
const item = (id, values = {}) => toItem({ rowNumber: ++row, values: {
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Description: 'Магазин', Amount: 125050, Currency: 'KZT',
  Direction: 'Debit', Type: 'Expense', Status: 'Confirmed', ...values,
} });
const ids = (list) => list.map((entry) => entry.id).join(' ');
const find = (items, filters = {}, rest = {}) => ids(findItems(items, { filters: { ...DEFAULT_FILTERS, ...filters }, ...rest }));

test('поиск: описание без учёта регистра и «ё», комментарий, сумма в любом привычном виде', () => {
  const items = [item('a', { Description: 'Ёлочный базар' }), item('b', { Comment: 'подарок маме', Amount: 99900 }), item('c', { Description: 'Дом 1250' })];
  assert.equal(find(items, { query: 'ЕЛОЧНЫЙ' }), 'a');
  assert.equal(find(items, { query: ' Подарок  МАМЕ ' }), 'b');
  for (const query of ['1250,50', '1 250.5', '1250,5']) assert.equal(find(items, { query }), 'c a', query);
  assert.equal(find(items, { query: '999' }), 'b');
  assert.equal(find(items, { query: 'ничего' }), '');
});

test('фильтры: месяц, счёт, тип, категория, «Без категории», исключённые', () => {
  const items = [item('a', { CategoryID: 'food' }), item('b', { Date: '2026-12-01' }), item('c', { Type: 'Transfer' }), item('d', { Status: 'Archived' }), item('e', { Bank: 'Halyk', Type: 'Income', Direction: 'Credit' })];
  assert.equal(find(items, { month: '2026-12' }), 'b');
  assert.equal(find(items, { type: 'Transfer' }), 'c');
  assert.equal(find(items, { category: 'food' }), 'a');
  assert.equal(find(items, { category: 'none' }), 'b e', 'у перевода категории нет, он не «Без категории»');
  assert.equal(find(items), 'b e c a');
  assert.equal(find(items, { archived: true }), 'b e d c a');
  assert.equal(find(items, {}, { accounts: new Set(['Halyk|KZ00TEST4417']) }), 'e');
});

test('сортировка по сумме и описанию; строки без значения всегда в конце', () => {
  const items = [item('a', { Amount: 100, Description: 'Б' }), item('b', { Amount: 900, Description: 'А' }), item('c', { Amount: 500, Direction: 'Credit', Description: 'В' }), item('d', { Amount: null, Description: '' })];
  assert.equal(find(items, {}, { sort: { key: 'amount', dir: 1 } }), 'b a c d');
  assert.equal(find(items, {}, { sort: { key: 'amount', dir: -1 } }), 'c a b d');
  assert.equal(find(items, {}, { sort: { key: 'description', dir: 1 } }), 'b a c d');
  assert.equal(find(items, {}, { sort: { key: 'description', dir: -1 } }), 'c a b d');
});

test('итоги: валюты отдельно, переводы и исключённые не считаются, возврат уменьшает расход и без покупки в списке', () => {
  const items = [
    item('buy', { Amount: 10000 }), item('in', { Type: 'Income', Direction: 'Credit', Amount: 50000 }), item('usd', { Currency: 'USD', Amount: 700 }),
    item('tr', { Type: 'Transfer', Amount: 99999 }), item('ex', { Status: 'Archived', Amount: 77777 }),
    item('ref', { Type: 'Refund', Direction: 'Credit', Amount: 4000, RelatedTransactionID: 'buy' }), item('free', { Type: 'Refund', Direction: 'Credit', Amount: 300 }),
  ];
  assert.deepEqual([...totalsOf(items, items)], [['KZT', { income: 50000, expense: 6000 }], ['USD', { income: 0, expense: 700 }]]);
  assert.deepEqual([...totalsOf(items.filter((entry) => entry.id === 'ref'), items)], [['KZT', { income: 0, expense: -4000 }]]);
  assert.equal(sumText(items.slice(0, 3)).replaceAll('\u00A0', ' '), '+400,00 ₸, \u22127,00 USD');
});

test('подписи счетов: 4 последних цифры; при совпадении — номер целиком', () => {
  const items = [item('a'), item('b', { AccountID: 'KZ99OTHER4417' }), item('c', { Bank: 'Halyk', AccountID: '8025' })];
  assert.deepEqual([...accountLabels(items).values()].sort(), ['Halyk ·· 8025', 'Kaspi, KZ00TEST4417', 'Kaspi, KZ99OTHER4417']);
});

test('похожие: то же описание и тип, только учитываемые', () => {
  const items = [item('a'), item('b', { Description: ' магазин ' }), item('c', { Type: 'Income' }), item('d', { Status: 'Archived' }), item('e', { Description: 'Другой' })];
  assert.equal(ids(similarTo(items[0], items)), 'b');
});

test('столбец «Категория»: без загруженных категорий — тип; у перевода — тип; неизвестный ключ назван словами', () => {
  const categories = [{ CategoryID: 'food', Name: 'Продукты', Type: 'Expense' }];
  assert.equal(categoryView(item('a'), null).text, 'Расход');
  assert.equal(categoryView(item('a'), categories).text, 'Без категории');
  assert.deepEqual(categoryView(item('a', { CategoryID: 'food' }), categories), { text: 'Продукты', tone: 'c1' });
  assert.equal(categoryView(item('a', { CategoryID: 'food', Type: 'Transfer' }), categories).text, 'Перевод');
  assert.equal(categoryView(item('a', { CategoryID: 'zzz' }), categories).text, 'Категории нет в таблице');
});

test('склонения', () => {
  assert.deepEqual([1, 2, 5, 11, 21, 112].map((n) => plural(n, 'операция', 'операции', 'операций')), ['операция', 'операции', 'операций', 'операций', 'операция', 'операций']);
  assert.deepEqual([1, 11, 21, 4].map(ofOperations), ['1 операции', '11 операций', '21 операции', '4 операций']);
});

test('подпись счёта по окончанию карты; у счетов одной карты в разных валютах — валюта', () => {
  const imports = [
    { Bank: 'Freedom', AccountID: 'KZ00FAKE0000000001KZT', ParserVersion: 'freedom-supercard/1.1;card=4110', ImportDate: '2026-12-01', ImportStatus: 'Completed' },
    { Bank: 'Freedom', AccountID: 'KZ00FAKE0000000002USD', ParserVersion: 'freedom-supercard/1.1;card=4110', ImportDate: '2026-12-01', ImportStatus: 'Completed' },
    { Bank: 'Kaspi', AccountID: 'KZ00TEST4417', ParserVersion: 'kaspi-gold/0.2.0;card=1111', ImportDate: '2026-11-01', ImportStatus: 'Completed' },
    { Bank: 'Kaspi', AccountID: 'KZ00TEST4417', ParserVersion: 'kaspi-gold/0.2.0;card=2222', ImportDate: '2026-12-01', ImportStatus: 'Cancelled' },
  ];
  assert.equal(cardEndings(imports).get('Kaspi|KZ00TEST4417'), '1111', 'отменённый импорт не в счёт');
  const items = [
    { bank: 'Freedom', account: 'KZ00FAKE0000000001KZT', accountKey: 'Freedom|KZ00FAKE0000000001KZT' },
    { bank: 'Freedom', account: 'KZ00FAKE0000000002USD', accountKey: 'Freedom|KZ00FAKE0000000002USD' },
    { bank: 'Kaspi', account: 'KZ00TEST4417', accountKey: 'Kaspi|KZ00TEST4417' },
  ];
  assert.deepEqual([...accountLabels(items, [], { imports }).values()].sort(), ['Freedom *4110', 'Freedom *4110 USD', 'Kaspi *1111']);
  assert.deepEqual([...accountLabels(items, []).values()].sort(), ['Freedom ·· 0001', 'Freedom ·· 0002', 'Kaspi ·· 4417'], 'без импортов — как раньше');
});
