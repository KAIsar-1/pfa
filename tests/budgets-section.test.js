// QUEUE-20 (W66–W68): план и факт, экран «Бюджеты», «Бюджеты на пределе», «+ Бюджет» — через настоящую связку
// createSheetsLink и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { startApp } from '../ui/app.js';
import { mountAccountsSection } from '../ui/accounts-section.js';
import { budgetBook, levelOf, readBudgets } from '../ui/budgets-model.js';
import { mountBudgetsSection } from '../ui/budgets-section.js';
import { mountHomeSection } from '../ui/home-section.js';
import { toItem } from '../ui/operations-model.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-11-01T09:00:00.000Z';
const TODAY = '2026-12-14';
const CARD = 'KZ00TEST4417';
const HALYK = 'KZ00TEST8025';
const tx = (id, date, amount, categoryId = 'food', o = {}) => ({
  TransactionID: id, Date: date, Bank: 'Kaspi', AccountID: CARD, Description: `Операция ${id}`, NormalizedDescription: `операция ${id}`, Amount: Math.abs(amount), Currency: 'KZT',
  Direction: amount < 0 ? 'Debit' : 'Credit', Type: amount < 0 ? 'Expense' : 'Income', CategoryID: categoryId, Fingerprint: 'f', ImportID: 'DEC', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...o,
});
const halyk = { Bank: 'Halyk', AccountID: HALYK };
const usd = { AccountID: 'KZ00TEST0840', Currency: 'USD' };
const ROWS = [
  tx('n1', '2026-11-05', -40000), tx('n2', '2026-11-06', -10000, 'cafe'),
  tx('d1', '2026-12-02', -30000), tx('d2', '2026-12-03', -20000, 'food', halyk), tx('d3', '2026-12-04', -9500, 'cafe'), tx('d4', '2026-12-05', -700, ''),
  tx('d5', '2026-12-05', -1000, 'transport'), tx('r', '2026-12-06', 5000, '', { Type: 'Refund', RelatedTransactionID: 'd1' }),
  tx('t', '2026-12-06', -90000, '', { Type: 'Transfer' }), tx('x', '2026-12-06', -77000, 'food', { Status: 'Archived' }), tx('u', '2026-12-07', -4600, 'clothes', usd),
];
const PERIODS = [['NOV', '2026-11-01', '2026-11-30', {}], ['DEC', '2026-12-01', '2026-12-10', {}], ['H', '2026-12-01', '2026-12-10', halyk], ['U', '2026-12-01', '2026-12-10', { AccountID: usd.AccountID }]]
  .map(([id, from, to, o]) => ({ ImportID: id, Bank: 'Kaspi', AccountID: CARD, Filename: `${id}.pdf`, ImportStatus: 'Completed', PeriodStart: from, PeriodEnd: to, StatementBalance: 100000, CreatedAt: T0, ...o }));
const limit = (BudgetID, Month, CategoryID, Limit, AccountID = '', Currency = 'KZT') => ({ BudgetID, Month, CategoryID, Limit, Currency, AccountID });
const LIMITS = [
  limit('b1', '2026-12', 'food', 50000), limit('b2', '2026-12', 'cafe', 10000), limit('b3', '2026-12', 'food', 20000, CARD), limit('b4', '2026-12', 'clothes', 10000, usd.AccountID, 'USD'),
  limit('b5', '2026-11', 'food', 45000), limit('b6', '2026-11', 'transport', 3000), limit('b7', '2026-11', 'cafe', 5000, HALYK),
];
const contextOf = (accounts = []) => ({ categories: STARTER_CATEGORIES, imports: PERIODS, events: [], accounts });
const itemsOf = (rows) => rows.map((values, index) => toItem({ rowNumber: index + 2, values }));
const bookOf = ({ rows = ROWS, limits = LIMITS, accounts = [], chosen = [] } = {}) => budgetBook(itemsOf(rows), contextOf(accounts), limits, { accounts: new Set(chosen), today: TODAY });
const brief = (list) => list.map((row) => [row.budget.id, row.fact, row.limit, row.level]);

// ---------- план и факт ----------

test('факт: возврат уменьшает категорию покупки; переводы, исключённые и другая валюта не считаются', () => {
  const data = bookOf().month('2026-12');
  assert.deepEqual(brief(data.general), [['b2', 9500, 10000, 'near'], ['b1', 45000, 50000, 'near']]);
  assert.deepEqual(brief(data.byAccount), [['b3', 25000, 20000, 'over'], ['b4', 4600, 10000, '']]);
  assert.deepEqual([data.plan, data.fact], [60000, 54500], 'лимиты по счетам в итог второй раз не входят');
  assert.deepEqual(data.unplanned.map((row) => [row.categoryId, row.fact]), [['transport', 1000], ['none', 700]]);
  assert.deepEqual(data.others, [{ currency: 'USD', expense: 4600 }]);
  assert.deepEqual([levelOf(8999, 10000), levelOf(9000, 10000), levelOf(10000, 10000), levelOf(10001, 10000)], ['', 'near', 'near', 'over']);
});

test('фильтр по счетам: общий лимит не сравнивается, итог остаётся по всем счетам, лимиты других счетов скрыты', () => {
  const data = bookOf({ chosen: [`Halyk|${HALYK}`] }).month('2026-12');
  assert.deepEqual(data.general.map((row) => [row.budget.id, row.fact, row.total, row.isCompared, row.level]), [['b2', 0, 9500, false, ''], ['b1', 20000, 45000, false, '']]);
  assert.deepEqual([data.byAccount.length, data.plan, data.fact], [0, 60000, 54500]);
  const dollars = bookOf({ chosen: [`Kaspi|${usd.AccountID}`] });
  assert.equal(dollars.currency, 'USD');
  assert.deepEqual(dollars.month('2026-12').unplanned, [], 'категорию закрывает лимит этого счёта');
  assert.deepEqual(dollars.byMonth().at(-1), { month: '2026-12', hasPlan: true, plan: 10000, fact: 4600 });
});

test('копия плана: только недостающие лимиты прошлого месяца и только существующих категорий', () => {
  const limits = [...LIMITS, limit('b8', '2026-11', 'нет-такой', 100)];
  assert.deepEqual(bookOf({ limits }).month('2026-12').copy, [
    { month: '2026-12', categoryId: 'transport', accountId: '', limit: 3000, currency: 'KZT' }, { month: '2026-12', categoryId: 'cafe', accountId: HALYK, limit: 5000, currency: 'KZT' },
  ]);
  assert.equal(bookOf({ limits }).month('2027-01').copy.length, 4);
});

test('скрытый счёт: его лимит не виден и не копируется, а расходы входят в общий факт', () => {
  const book = bookOf({ accounts: [{ AccountID: CARD, Bank: 'Kaspi', IsActive: false }] });
  assert.equal(book.budgets.some((row) => row.accountId === CARD), false);
  assert.equal(book.accounts.some((view) => view.accountId === CARD), false);
  assert.equal(book.month('2026-12').fact, 54500);
});

test('месяцы: подряд, от первых данных до следующего за текущим; опечатка в году список не растягивает', () => {
  assert.deepEqual(bookOf().months, ['2026-11', '2026-12', '2027-01']);
  assert.deepEqual(bookOf({ limits: [limit('z', '0202-12', 'food', 100)] }).months, ['2026-11', '2026-12', '2027-01']);
  const empty = bookOf({ rows: [], limits: [] });
  assert.deepEqual([empty.months, empty.latest, empty.rowsShown], [['2026-12', '2027-01'], '2026-12', []]);
});

test('по месяцам: факт по категориям с лимитом, без плана — все расходы; клетка знает, чьи это расходы', () => {
  const book = bookOf({ limits: LIMITS.filter((row) => row.Month === '2026-12') });
  assert.deepEqual(book.byMonth(), [{ month: '2026-11', hasPlan: false, plan: 0, fact: 50000 }, { month: '2026-12', hasPlan: true, plan: 60000, fact: 54500 }]);
  assert.deepEqual(book.categoryIds(), ['food', 'cafe', 'transport', 'clothes', 'none']);
  const filtered = bookOf({ chosen: [`Kaspi|${CARD}`, `Halyk|${HALYK}`] });
  const cell = filtered.cellOf('2026-12', 'food');
  assert.deepEqual([cell.plan, cell.fact, cell.isOver, cell.general, cell.accounts], [20000, 25000, true, 50000, [`Kaspi|${CARD}`]]);
  assert.deepEqual(filtered.cellOf('2026-12', 'transport').accounts, [`Kaspi|${CARD}`, `Halyk|${HALYK}`]);
});

test('строки с ошибкой не показываются, но сосчитаны', () => {
  const bad = [limit('', '2026-12', 'food', 1), limit('a', '12.2026', 'food', 1), limit('b', '2026-12', '', 1), limit('c', '2026-12', 'food', null), limit('d', '2026-12', 'cafe', 1, '', 'USD'), limit('e', '2026-12', 'food', 7)];
  const { budgets, skipped } = readBudgets([LIMITS[0], ...bad]);
  assert.deepEqual([budgets.map((row) => row.id), skipped], [['b1'], 6]);
});

// ---------- экран ----------

const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const byClass = (node, name) => all(node, (n) => hasClass(n, name));
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type, value) => { for (const fn of node.listeners[type] ?? []) fn(value); };
const plain = (text) => text.replace(/\s+/g, ' ');

async function setup({ mount = mountBudgetsSection, limits = LIMITS, transactions = ROWS, imports = PERIODS, old = false } = {}) {
  const grids = readyGrids();
  if (old) grids.Budgets[0].pop();
  grids.Transactions.push(...transactions.map((v) => rowOf('Transactions', v)));
  grids.Categories.push(...STARTER_CATEGORIES.map((v) => rowOf('Categories', v)));
  grids.ImportLog.push(...imports.map((v) => rowOf('ImportLog', v)));
  grids.Budgets.push(...limits.map((v) => rowOf('Budgets', v)));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl: server.fetchImpl, sleep: async () => {} });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl: server.fetchImpl, createApi: () => api });
  const root = new FakeEl('div');
  const actionsRoot = new FakeEl('div');
  const opened = [];
  const budgets = [];
  const section = mount({
    root, actionsRoot, documentRef: fakeDocument(), windowRef: null, editor: link.editor, loadTransactions: link.loadTransactions, today: () => TODAY,
    openOperations: (filters) => opened.push(filters), openBudgets: (wanted) => budgets.push(wanted),
  });
  await settle();
  const dialog = () => all(root, (n) => n.tagName === 'dialog').at(-1) ?? null;
  const button = (text, node = dialog() ?? root) => {
    const found = all(node, (n) => n.tagName === 'button' && textOf(n).includes(text));
    assert.ok(found.length, `нет кнопки «${text}»: ${textOf(node)}`);
    return found.at(-1);
  };
  const saved = async () => {
    await settle();
    for (let i = 0; i < 500 && textOf(root).includes('Сохраняем'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
  };
  const sheet = () => server.state.sheets.find((entry) => entry.title === 'Budgets').grid.slice(1).filter((row) => row.some((value) => value !== ''));
  return { server, root, actionsRoot, section, opened, budgets, dialog, button, saved, sheet, text: () => plain(textOf(root)), rows: () => byClass(root, 'budget-row').map((n) => plain(textOf(n))) };
}
const field = (ctx, index) => all(ctx.dialog(), (n) => n.tagName === 'select')[index];
const sumOf = (ctx) => all(ctx.dialog(), (n) => n.tagName === 'input')[0];

test('«Месяц»: плитки, группы, неполный месяц, копия плана; открытие ничего не пишет', async () => {
  const ctx = await setup();
  assert.match(ctx.text(), /Декабрь 2026/);
  assert.match(ctx.text(), /Месяц неполный: данные до 10\.12\.2026/);
  assert.match(ctx.text(), /План 600 ₸ Факт 545 ₸ 91% плана Осталось 55 ₸/);
  assert.match(ctx.text(), /есть лимиты, которых здесь нет: 2/);
  assert.deepEqual(ctx.rows().slice(0, 4), [
    'Продукты Kaspi ·· 4417 250 ₸ из 200 ₸ Превышен на 50 ₸ 125%', 'Одежда Kaspi ·· 0840 46 USD из 100 USD Осталось 54 USD 46%',
    'Кафе 95 ₸ из 100 ₸ Почти исчерпан, осталось 5 ₸ 95%', 'Продукты 450 ₸ из 500 ₸ Почти исчерпан, осталось 50 ₸ 90%',
  ]);
  assert.match(ctx.text(), /Отдельно потрачено 46 USD/);
  assert.match(ctx.text(), /Расходы без общего лимита Транспорт 10 ₸ Нажмите, чтобы задать лимит Без категории 7 ₸/);
  byClass(ctx.root, 'budget-row').at(-1).click();
  assert.deepEqual(ctx.opened, [{ accounts: [], type: 'Expense', month: '2026-12', category: 'none' }]);
  byClass(ctx.root, 'round')[0].click();
  assert.match(ctx.text(), /Ноябрь 2026.*План 480 ₸ Факт 400 ₸ 83% плана/);
  assert.equal(byClass(ctx.root, 'round')[0].disabled, true);
  assert.equal(ctx.server.writes().length, 0);
  ctx.section.destroy();
  assert.equal(ctx.actionsRoot.children.length, 0);
});

test('новый лимит: проверки формы, запись в прежнюю таблицу, «Отменить»', async () => {
  const ctx = await setup({ old: true, limits: [LIMITS[0]] });
  ctx.button('Добавить лимит', ctx.actionsRoot).click();
  const submit = () => ctx.button('Сохранить', ctx.dialog()).click();
  submit();
  assert.match(textOf(ctx.dialog()), /Выберите категорию\./);
  byClass(ctx.dialog(), 'cat-field')[0].click();
  ctx.button('Продукты').click();
  for (const wrong of ['', '0', 'много']) { sumOf(ctx).value = wrong; submit(); assert.match(textOf(ctx.dialog()), /Введите сумму больше нуля/); }
  sumOf(ctx).value = '800';
  submit();
  assert.match(plain(textOf(ctx.dialog())), /Такой лимит уже есть: 500 ₸\. Откройте его и измените\./);
  assert.equal(ctx.server.writes().length, 0);
  field(ctx, 0).value = usd.AccountID;
  fire(field(ctx, 0), 'change');
  assert.match(textOf(ctx.dialog()), /Лимит на месяц, USD/);
  submit();
  await ctx.saved();
  assert.equal(ctx.dialog(), null);
  assert.match(ctx.text(), /Лимит сохранён/);
  assert.deepEqual(ctx.sheet()[1].slice(1), ['2026-12', 'food', 80000, 'USD', usd.AccountID]);
  ctx.button('Отменить', ctx.root).click();
  await ctx.saved();
  assert.equal(ctx.sheet().length, 1);
  assert.match(ctx.text(), /Изменение отменено/);
  ctx.section.destroy();
});

test('изменить, удалить и вернуть лимит; без изменений форма просто закрывается', async () => {
  const ctx = await setup();
  const open = () => byClass(ctx.root, 'budget-row')[2].click();
  open();
  assert.equal(sumOf(ctx).value, '100');
  all(ctx.dialog(), (n) => n.tagName === 'a')[0].click();
  assert.deepEqual(ctx.opened, [{ accounts: [], month: '2026-12', type: 'Expense', category: 'cafe' }]);
  ctx.button('Сохранить').click();
  assert.equal(ctx.dialog(), null);
  assert.equal(ctx.server.writes().length, 0);
  open();
  sumOf(ctx).value = '95,50';
  ctx.button('Сохранить').click();
  await ctx.saved();
  assert.ok(ctx.sheet().some((row) => row[0] === 'b2' && row[3] === 9550));
  const index = ctx.rows().findIndex((text) => text.startsWith('Кафе'));
  byClass(ctx.root, 'budget-row')[index].click();
  ctx.button('Удалить').click();
  await ctx.saved();
  assert.equal(ctx.sheet().some((row) => row[0] === 'b2'), false);
  ctx.button('Отменить', ctx.root).click();
  await ctx.saved();
  assert.ok(ctx.sheet().some((row) => row[0] === 'b2' && row[3] === 9550));
  ctx.section.destroy();
});

test('«Скопировать план» и «Отменить»; сбой записи оставляет «Повторить»', async () => {
  const ctx = await setup();
  ctx.server.fail('append', { status: 403, times: 1 });
  ctx.button('Скопировать план').click();
  await ctx.saved();
  assert.equal(ctx.sheet().length, LIMITS.length);
  ctx.button('Повторить', ctx.root).click();
  await ctx.saved();
  assert.match(ctx.text(), /План скопирован/);
  assert.equal(ctx.sheet().length, LIMITS.length + 2);
  assert.doesNotMatch(ctx.text(), /Скопировать план/);
  ctx.button('Отменить', ctx.root).click();
  await ctx.saved();
  assert.equal(ctx.sheet().length, LIMITS.length);
  ctx.section.destroy();
});

test('«По месяцам»: столбцы, таблица и история категории; сумма ведёт в «Операции», месяц открывается', async () => {
  const ctx = await setup();
  ctx.button('По месяцам').click();
  assert.deepEqual(byClass(ctx.root, 'month-row').map((n) => plain(textOf(n))), ['ноя 480 ₸ 400 ₸', 'дек 600 ₸ 545 ₸']);
  const table = byClass(ctx.root, 'budget-table')[0];
  const links = all(table, (n) => n.tagName === 'a');
  assert.equal(plain(links[0].attrs['aria-label']), 'Продукты, Ноябрь 2026: факт 400 ₸, план 450 ₸');
  links[1].click();
  assert.deepEqual(ctx.opened, [{ accounts: [], type: 'Expense', month: '2026-12', category: 'food' }]);
  all(table, (n) => n.tagName === 'button' && textOf(n).includes('Продукты'))[0].click();
  assert.match(plain(textOf(ctx.dialog())), /Продукты: план и факт.*Декабрь 2026 план 500 ₸ 450 ₸ осталось 50 ₸ Ноябрь 2026 план 450 ₸ 400 ₸/);
  byClass(ctx.root, 'month-row')[0].click();
  assert.match(ctx.text(), /Ноябрь 2026.*Лимиты месяца/);
  ctx.section.destroy();
});

test('переход с «Главной» открывает месяц и счёт; пустая таблица; ошибка в листе называет строку', async () => {
  const ctx = await setup();
  ctx.section.show({ month: '2026-12', accounts: [`Halyk|${HALYK}`] });
  assert.match(ctx.text(), /Показаны расходы: Halyk ·· 8025/);
  assert.match(ctx.text(), /Лимит по счетам не делится/);
  ctx.section.destroy();
  const empty = await setup({ limits: [], transactions: [], imports: [] });
  assert.match(empty.text(), /Бюджет пока не с чем сравнить/);
  assert.equal(empty.button('Добавить лимит', empty.actionsRoot).hidden, false, 'лимит можно задать сразу');
  empty.section.destroy();
  const broken = await setup({ limits: [limit('b1', '2026-12', 'food', 'сто')] });
  assert.match(broken.text(), /Лист Budgets, строка 2/);
  assert.doesNotMatch(broken.text(), /сто\b/);
  broken.section.destroy();
});

// ---------- «Главная», «Счета», каркас ----------

test('«Главная»: лимиты на пределе, самые исчерпанные сверху; ошибка в листе Budgets остальное не закрывает', async () => {
  const ctx = await setup({ mount: mountHomeSection });
  assert.deepEqual(ctx.rows().map((text) => text.split(' ')[0]), ['Продукты', 'Кафе', 'Продукты']);
  all(ctx.root, (n) => n.tagName === 'a' && n.textContent === 'Все бюджеты')[0].click();
  assert.deepEqual(ctx.budgets, [{ month: '2026-12', accounts: [] }]);
  byClass(ctx.root, 'budget-row')[0].click();
  sumOf(ctx).value = '1000';
  ctx.button('Сохранить').click();
  await ctx.saved();
  assert.equal(ctx.rows().length, 2, 'лимит больше не на пределе');
  ctx.section.destroy();
  const broken = await setup({ mount: mountHomeSection, limits: [limit('b1', '2026-12', 'food', 'сто')] });
  assert.match(broken.text(), /Остаток на счетах/);
  assert.match(broken.text(), /Лимиты не загрузились/);
  broken.section.destroy();
});

test('«Счета»: «+ Бюджет» открывает форму с этим счётом и его валютой', async () => {
  const ctx = await setup({ mount: mountAccountsSection });
  all(ctx.root, (n) => n.tagName === 'button' && n.attrs['aria-label'] === 'Добавить лимит для счёта «Kaspi ·· 0840»')[0].click();
  await settle();
  assert.equal(field(ctx, 0).value, usd.AccountID);
  byClass(ctx.dialog(), 'cat-field')[0].click();
  ctx.button('Одежда').click();
  sumOf(ctx).value = '70';
  ctx.button('Сохранить').click();
  assert.match(textOf(ctx.dialog()), /Такой лимит уже есть/, 'прежние лимиты дочитались');
  byClass(ctx.dialog(), 'cat-field')[0].click();
  ctx.button('Кафе').click();
  ctx.button('Сохранить').click();
  await ctx.saved();
  assert.deepEqual(ctx.sheet().at(-1).slice(1), ['2026-12', 'cafe', 7000, 'USD', usd.AccountID]);
  ctx.section.destroy();
});

test('каркас: #budgets открывает раздел; переход с «Главной» применяется один раз', async () => {
  const listeners = new Set();
  const win = { location: { hash: '#home' }, scrollTo() {}, addEventListener: (type, fn) => { if (type === 'hashchange') listeners.add(fn); }, removeEventListener: (type, fn) => listeners.delete(fn) };
  const auth = { getState: () => ({ status: 'signed_in', expiresAt: null }), getAccessToken: () => 'tok', subscribe: () => () => {}, signIn: async () => {}, signOut: async () => {} };
  const link = { getApi: () => ({ inspectSpreadsheet: async () => ({ status: 'READY', sheets: [] }) }), loadTransactions: async () => ({ rows: [] }), editor: {} };
  const log = [];
  let home = null;
  const root = new FakeEl('div');
  const app = startApp({
    root, auth, link, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, windowRef: win,
    sections: {
      mountHome: (options) => { home = options; return { reload() {}, setReview() {}, destroy() {} }; },
      mountBudgets: () => ({ reload: () => log.push('reload'), show: (wanted) => log.push(wanted), destroy() {} }),
    },
  });
  await settle();
  const go = (hash) => { win.location.hash = hash; for (const fn of [...listeners]) fn(); };
  home.openBudgets({ month: '2026-12', accounts: [] });
  go('#budgets');
  assert.equal(root.find((n) => n.tagName === 'a' && n.attrs['aria-current'] === 'page').attrs.href, '#budgets');
  go('#home');
  go('#budgets');
  assert.deepEqual(log, [{ month: '2026-12', accounts: [] }, 'reload']);
  app.stop();
});
