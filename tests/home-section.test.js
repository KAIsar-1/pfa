// QUEUE-19 (W59–W63): «Главная», остаток по дням и графики — через настоящую связку createSheetsLink
// и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { accountViews, finishedImports } from '../ui/accounts-model.js';
import { accountBalanceDays, balanceAt, totalBalanceDays } from '../ui/balance-days.js';
import { axisOf, axisText, dayTicks, knownParts, layoutFlow } from '../ui/charts.js';
import { categoryRows, changeText, donutSlices, flowOf, homeData, periodTitle } from '../ui/home-model.js';
import { mountAccountsSection } from '../ui/accounts-section.js';
import { mountHomeSection } from '../ui/home-section.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { startApp } from '../ui/app.js';
import { toItem } from '../ui/operations-model.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-11-01T09:00:00.000Z';
const BANK = 'Kaspi|KZ00TEST4417';
const tx = (id, date, amount, o = {}) => ({
  TransactionID: id, Date: date, Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Description: `Операция ${id}`, NormalizedDescription: `операция ${id}`, Amount: Math.abs(amount), Currency: 'KZT',
  Direction: amount < 0 ? 'Debit' : 'Credit', Type: amount < 0 ? 'Expense' : 'Income', CategoryID: amount < 0 ? 'food' : 'salary', Fingerprint: 'f', ImportID: 'DEC', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...o,
});
const imp = (id, from, to, balance, o = {}) => ({ ImportID: id, Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Filename: `${id}.pdf`, ImportStatus: 'Completed', PeriodStart: from, PeriodEnd: to, StatementBalance: balance, CreatedAt: T0, ...o });
const opening = (date, amount) => tx('cash-opening', date, amount, { Bank: 'Наличные', AccountID: 'cash', ImportID: '', Type: 'OpeningBalance', CategoryID: '', Description: 'Остаток на начало' });
const spent = (id, date, amount, o = {}) => tx(id, date, amount, { Bank: 'Наличные', AccountID: 'cash', ImportID: '', ...o });
const event = (id, o) => ({ ChangeID: `${id}-1`, OperationID: 'op', TransactionID: id, ChangedAt: T0, ...o });
const itemsOf = (rows) => rows.map((values, index) => toItem({ rowNumber: index + 2, values }));
const contextOf = ({ imports = [], events = [], accounts = [] } = {}) => ({ categories: STARTER_CATEGORIES, imports, events, accounts });

function series(rows, source, key = BANK) {
  const items = itemsOf(rows);
  const context = contextOf(source);
  const view = accountViews(items, context).find((entry) => entry.key === key);
  return accountBalanceDays(view, items, { statements: finishedImports(context.imports, context.events), events: context.events });
}

// ---------- остаток по дням ----------

test('остаток считается назад от выписки; раньше её начала неизвестен, после конца держится последний', () => {
  const days = series([tx('a', '2026-12-02', -3000), tx('b', '2026-12-04', 10000)], { imports: [imp('DEC', '2026-12-01', '2026-12-05', 50000)] });
  assert.deepEqual([...days.days].sort(), [['2026-12-01', 43000], ['2026-12-02', 40000], ['2026-12-03', 40000], ['2026-12-04', 50000], ['2026-12-05', 50000]]);
  assert.deepEqual([balanceAt(days, '2026-11-30'), balanceAt(days, '2026-12-20')], [null, 50000]);
  assert.deepEqual([days.mismatches, days.gaps], [[], []]);
});

test('две выписки подряд: сходятся — без замечаний; не сходятся — верим остатку выписки и говорим на сколько', () => {
  const imports = [imp('NOV', '2026-11-28', '2026-11-30', 20000), imp('DEC', '2026-12-01', '2026-12-02', 15000)];
  const good = series([tx('a', '2026-12-01', -5000), tx('n', '2026-11-29', -1000, { ImportID: 'NOV' })], { imports });
  assert.deepEqual([good.days.get('2026-11-30'), good.days.get('2026-11-28'), good.mismatches], [20000, 21000, []]);
  const bad = series([tx('a', '2026-12-01', -4000)], { imports });
  assert.deepEqual(bad.mismatches, [{ day: '2026-11-30', minor: -1000 }]);
  assert.equal(bad.days.get('2026-11-30'), 20000);
});

test('выписка сделана среди дня: операции этого дня из следующей выписки — не расхождение', () => {
  const imports = [imp('A', '2026-12-01', '2026-12-03', 20000), imp('B', '2026-12-01', '2026-12-05', 17000)];
  const days = series([tx('a', '2026-12-03', -1000, { ImportID: 'A' }), tx('b', '2026-12-03', -3000, { ImportID: 'B' })], { imports });
  assert.deepEqual(days.mismatches, []);
  assert.deepEqual([days.days.get('2026-12-03'), days.days.get('2026-12-02')], [17000, 21000]);
});

test('перерыв между выписками: остаток неизвестен; если до и после он одинаковый — деньги не двигались', () => {
  const rows = [tx('a', '2026-12-10', -5000)];
  const gap = series(rows, { imports: [imp('NOV', '2026-11-01', '2026-11-30', 90000), imp('DEC', '2026-12-04', '2026-12-10', 15000)] });
  assert.deepEqual(gap.gaps, [{ from: '2026-12-01', to: '2026-12-03' }]);
  assert.deepEqual([gap.days.get('2026-12-04'), balanceAt(gap, '2026-12-02'), gap.days.get('2026-11-30')], [20000, null, 90000]);
  const calm = series(rows, { imports: [imp('NOV', '2026-11-01', '2026-11-30', 20000), imp('DEC', '2026-12-04', '2026-12-10', 15000)] });
  assert.deepEqual([calm.gaps, calm.days.get('2026-12-02')], [[], 20000]);
});

test('нет начала периода или остатка: ничего не выдумываем; отменённый импорт не считается', () => {
  const bare = series([tx('a', '2026-12-04', -5000)], { imports: [imp('DEC', '', '2026-12-05', 15000)] });
  assert.deepEqual([...bare.days], [['2026-12-05', 15000]]);
  const none = series([tx('a', '2026-12-04', -5000)], { imports: [imp('DEC', '2026-12-01', '2026-12-05', '')] });
  assert.deepEqual([none.days.size, balanceAt(none, '2026-12-05')], [0, null]);
  const cancelled = series([tx('a', '2026-12-04', -5000)], { imports: [imp('DEC', '2026-12-01', '2026-12-05', 15000, { ImportStatus: 'Cancelled' })] });
  assert.equal(cancelled.days.size, 0);
});

test('исключённая пользователем операция выписки остаток меняет, второй экземпляр дубликата — нет', () => {
  const rows = [tx('a', '2026-12-04', -5000, { Status: 'Archived' }), tx('d', '2026-12-04', -700, { Status: 'Archived' })];
  const events = [event('a', { Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', Reason: 'USER_EXCLUDED' }), event('d', { Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', Reason: 'DUPLICATE' })];
  const days = series(rows, { imports: [imp('DEC', '2026-12-01', '2026-12-05', 15000)], events });
  assert.equal(days.days.get('2026-12-03'), 20000);
});

test('наличные: от остатка на начало вперёд; раньше неизвестно; исключённая трата не считается', () => {
  const rows = [opening('2026-12-10', 100000), spent('s0', '2026-12-08', -500), spent('s1', '2026-12-12', -2000), spent('s2', '2026-12-12', -9000, { Status: 'Archived' })];
  const days = series(rows, {}, 'Наличные|cash');
  assert.deepEqual([...days.days], [['2026-12-10', 100000], ['2026-12-11', 100000], ['2026-12-12', 98000]]);
  assert.equal(balanceAt(days, '2026-12-09'), null);
});

test('сумма счетов известна, только когда известен каждый', () => {
  const make = (days) => ({ days: new Map(days), to: days.at(-1)[0] });
  const list = [make([['2026-12-01', 10], ['2026-12-02', 20]]), make([['2026-12-02', 5]])];
  assert.deepEqual(totalBalanceDays(list, ['2026-12-01', '2026-12-02', '2026-12-03']).map((point) => point.minor), [null, 25, 25]);
  assert.equal(totalBalanceDays([], ['2026-12-01'])[0].minor, null);
});

// ---------- итоги периода ----------

const PERIODS = [imp('NOV', '2026-11-01', '2026-11-30', 90000), imp('DEC', '2026-12-01', '2026-12-10', 120000)];
const ROWS = [
  tx('n1', '2026-11-03', -10000), tx('n2', '2026-11-25', -90000), tx('n3', '2026-11-05', 200000),
  tx('d1', '2026-12-02', -15000), tx('d2', '2026-12-03', -5000, { CategoryID: '' }), tx('d3', '2026-12-05', 100000),
  tx('t', '2026-12-06', -50000, { Type: 'Transfer', CategoryID: '' }), tx('x', '2026-12-06', -70000, { Status: 'Archived' }),
  tx('u', '2026-12-07', -4599, { Currency: 'USD', AccountID: 'KZ00TEST0840' }),
];

test('итоги месяца: переводы, исключённые и другая валюта не считаются; неполный месяц сравнивается с теми же числами', () => {
  const data = homeData(itemsOf(ROWS), contextOf({ imports: PERIODS }), { month: '2026-12' });
  assert.deepEqual([data.currency, data.totals.income, data.totals.expense, data.totals.result], ['KZT', 100000, 20000, 80000]);
  assert.equal(data.previous.label, 'к 1–10 ноября');
  assert.deepEqual([data.previous.expense, changeText(data.totals.expense, data.previous.expense)], [10000, '+100%'], 'трата 25 ноября в сравнение не входит');
  assert.deepEqual(data.others, [{ currency: 'USD', income: 0, expense: 4599, balance: null }]);
  assert.equal(periodTitle('2026-12', data.range), 'Декабрь 2026 · неполный');
  assert.deepEqual([data.spending.length, data.spending[1]], [10, { day: '2026-12-02', minor: 15000 }]);
  assert.deepEqual(data.biggest.map((item) => item.id), ['d1', 'd2']);
  assert.ok(!data.recent.some((item) => item.id === 'x'));
});

test('прошлый месяц загружен не с начала — сравнения нет; «Весь период» тоже без него', () => {
  const imports = [imp('NOV', '2026-11-15', '2026-11-30', 90000), PERIODS[1]];
  const rows = ROWS.filter((row) => row.Date > '2026-11-15');
  assert.equal(homeData(itemsOf(rows), contextOf({ imports }), { month: '2026-12' }).previous, null);
  assert.equal(homeData(itemsOf(ROWS), contextOf({ imports: PERIODS }), { month: '' }).previous, null);
});

test('возврат уменьшает расход в свой день и в категории покупки, даже если покупка на другом счёте или в другом месяце', () => {
  const rows = [tx('p', '2026-11-28', -30000, { CategoryID: 'clothes' }), tx('r', '2026-12-04', 30000, { Type: 'Refund', CategoryID: '', RelatedTransactionID: 'p', AccountID: 'KZ00TEST1111' }), tx('f', '2026-12-04', -8000)];
  const data = homeData(itemsOf(rows), contextOf(), { month: '2026-12' });
  assert.equal(data.totals.expense, -22000);
  assert.equal(data.spending.find((point) => point.day === '2026-12-04').minor, -22000);
  const rowsView = categoryRows(data.totals, STARTER_CATEGORIES);
  assert.deepEqual([rowsView.rows.map((row) => row.id), rowsView.returned.map((row) => [row.id, row.minor])], [['food'], [['clothes', 30000]]]);
  assert.deepEqual(data.spendingOn('2026-12-04').map((item) => item.id).sort(), ['f', 'r']);
});

test('скрытый счёт: в остатке его нет, расходы остаются; фильтр по счёту сужает всё', () => {
  const imports = [...PERIODS, imp('H', '2026-12-01', '2026-12-10', 500000, { AccountID: 'KZ00TEST9999' })];
  const rows = [...ROWS, tx('h', '2026-12-08', -1000, { AccountID: 'KZ00TEST9999', ImportID: 'H' })];
  const accounts = [{ Bank: 'Kaspi', AccountID: 'KZ00TEST9999', AccountName: '', Currency: 'KZT', IsActive: false }];
  const all = homeData(itemsOf(rows), contextOf({ imports, accounts }), { month: '2026-12' });
  assert.deepEqual([all.balance.minor, all.totals.expense], [120000, 21000]);
  const one = homeData(itemsOf(rows), contextOf({ imports }), { month: '2026-12', accounts: new Set(['Kaspi|KZ00TEST9999']) });
  assert.deepEqual([one.balance.minor, one.totals.expense, one.totals.income], [500000, 1000, 0]);
});

test('схема и круг: суммы сходятся; расходы больше доходов — «Из остатка»; серые категории вместе', () => {
  const ids = STARTER_CATEGORIES.filter((row) => row.Type === 'Expense').map((row) => row.CategoryID);
  assert.ok(ids.length > 7);
  const rows = ids.slice(0, 8).map((CategoryID, index) => tx(`c${index}`, '2026-12-02', -1000 * (index + 1), { CategoryID }));
  const data = homeData(itemsOf([...rows, tx('i', '2026-12-01', 6000)]), contextOf(), { month: '2026-12' });
  const flow = flowOf(data.totals, STARTER_CATEGORIES);
  const into = (id) => flow.links.filter((link) => link.to === id).reduce((sum, link) => sum + link.minor, 0);
  const from = (id) => flow.links.filter((link) => link.from === id).reduce((sum, link) => sum + link.minor, 0);
  assert.deepEqual([into('all'), from('all'), from('spent'), flow.total], [36000, 36000, 36000, 36000]);
  assert.deepEqual(flow.links.find((link) => link.from === 'before'), { from: 'before', to: 'all', minor: 30000 });
  const slices = donutSlices(categoryRows(data.totals, STARTER_CATEGORIES));
  assert.deepEqual([slices.length, slices.at(-1).label, slices.at(-1).id, slices.reduce((sum, slice) => sum + slice.minor, 0)], [6, 'Остальное', null, 36000]);
  assert.equal(flowOf(homeData([], contextOf(), {}).totals, STARTER_CATEGORIES), null);
});

// ---------- графики ----------

test('ось: круглые деления, ноль внизу; остаток — не уже 2% величины; подписи короткие', () => {
  assert.deepEqual(axisOf([0, 950000]).ticks, [0, 250000, 500000, 750000, 1000000]);
  assert.deepEqual(axisOf([0, 0]).ticks, [0, 100]);
  const flat = axisOf([120000000, 120000000], { zero: false });
  assert.ok(flat.low < 119000000 && flat.high > 121000000);
  assert.equal(new Set(flat.ticks.map((tick) => axisText(tick, flat.high))).size, flat.ticks.length, 'подписи не повторяются');
  assert.deepEqual([axisText(0, 5), axisText(25000000, 100000000), axisText(-2500000, 2500000)], ['0', '0,25 млн', '−25 тыс.']);
});

test('подписи дней не теснятся; неизвестные дни разрывают линию', () => {
  const days = Array.from({ length: 13 }, (_, index) => `2026-12-${String(index + 1).padStart(2, '0')}`);
  assert.deepEqual(dayTicks(days, 6).map((index) => days[index].slice(8)), ['01', '05', '10']);
  const long = Array.from({ length: 800 }, (_, index) => new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10));
  assert.ok(dayTicks(long, 5).length <= 5);
  assert.deepEqual(knownParts([{ minor: 1 }, { minor: 2 }, { minor: null }, { minor: 0 }]), [[0, 1], [3]]);
});

test('раскладка схемы: узлы не выходят за высоту, толщина линий у «Расходов» складывается', () => {
  const flow = flowOf(homeData(itemsOf(ROWS), contextOf({ imports: PERIODS }), { month: '' }).totals, STARTER_CATEGORIES);
  const { nodes, links } = layoutFlow(flow, { width: 600, height: 380, nodeWidth: 10, gap: 30, right: 150 });
  for (const node of nodes) assert.ok(node.y >= -0.01 && node.y + node.height <= 380.01, node.id);
  const out = links.filter((link) => link.from === 'spent').reduce((sum, link) => sum + link.width, 0);
  assert.ok(Math.abs(out - nodes.find((node) => node.id === 'spent').height) < 0.01);
});

// ---------- экран ----------

const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const byClass = (node, name) => all(node, (n) => hasClass(n, name));
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type, value) => { for (const fn of node.listeners[type] ?? []) fn(value); };
const plain = (text) => text.replace(/ /g, ' ');

function tableOf({ transactions = ROWS, imports = PERIODS, accounts = [] } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions.map((v) => rowOf('Transactions', v)));
  grids.Categories.push(...STARTER_CATEGORIES.map((v) => rowOf('Categories', v)));
  grids.ImportLog.push(...imports.map((v) => rowOf('ImportLog', v)));
  grids.Accounts.push(...accounts.map((v) => rowOf('Accounts', v)));
  return createFakeSheets({ titles: Object.keys(grids), grids });
}
function linkOf(server, intercept = null) {
  const fetchImpl = (url, init) => intercept?.(String(url), init) ?? server.fetchImpl(url, init);
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl, sleep: async () => {} });
  return createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl, createApi: () => api });
}
async function setup({ mount = mountHomeSection, intercept, ...table } = {}) {
  const server = tableOf(table);
  const link = linkOf(server, intercept);
  const root = new FakeEl('div');
  const opened = [];
  const section = mount({ root, documentRef: fakeDocument(), windowRef: null, editor: link.editor, loadTransactions: link.loadTransactions, openOperations: (filters) => opened.push(filters) });
  await settle();
  return { server, link, root, section, opened, text: () => plain(textOf(root)), dialog: () => all(root, (n) => n.tagName === 'dialog').at(-1) ?? null };
}

test('«Главная»: открыт последний месяц; плитки, операции, категории и таблица схемы; в таблицу Google ничего не пишется', async () => {
  const ctx = await setup();
  assert.match(ctx.text(), /Остаток на счетах 1 200 ₸ по выпискам, самая ранняя — до 10\.12\.2026/);
  assert.match(ctx.text(), /Доходы \+1 000 ₸ −50% к 1–10 ноября/);
  assert.match(ctx.text(), /Расходы −200 ₸ \+100% к 1–10 ноября/);
  assert.match(ctx.text(), /Осталось от дохода 800 ₸ 80% дохода/);
  assert.match(ctx.text(), /Отдельно в USD: доходы 0 USD, расходы 45,99 USD\. Валюты не складываются\./);
  assert.match(ctx.text(), /Доходы Осталось 800 ₸ 80%/, 'те же числа, что на схеме, — таблицей');
  assert.match(ctx.text(), /Декабрь 2026 неполный: данные до 10\.12\.2026/);
  assert.doesNotMatch(ctx.text(), /Требуют проверки|Бюджет/);
  ctx.section.setReview(3);
  assert.match(ctx.text(), /Требуют проверки: 3/);
  ctx.section.setReview(0);
  assert.doesNotMatch(ctx.text(), /Требуют проверки/);
  assert.equal(ctx.server.writes().length, 0);
  ctx.section.destroy();
});

test('категория и «Все операции» открывают «Операции» с тем же периодом; месяц на графике меняет период', async () => {
  const ctx = await setup();
  const category = byClass(ctx.root, 'category-row').find((n) => textOf(n).includes('Продукты'));
  assert.equal(category.attrs.href, '#operations');
  category.click();
  byClass(ctx.root, 'legend-row').find((n) => textOf(n).includes('Без категории')).click();
  all(ctx.root, (n) => n.tagName === 'a' && n.textContent === 'Все операции')[0].click();
  assert.deepEqual(ctx.opened, [{ accounts: [], month: '2026-12', type: 'Expense', category: 'food' }, { accounts: [], month: '2026-12', type: 'Expense', category: 'none' }, { accounts: [], month: '2026-12' }]);
  byClass(ctx.root, 'month-row')[0].click();
  assert.match(ctx.text(), /Расходы −1 000 ₸/);
  assert.equal(byClass(ctx.root, 'month-row')[0].attrs['aria-pressed'], 'true');
  ctx.section.destroy();
});

test('окно «Остаток по дням»: список, операции дня, другой период; открывается и из карточки счёта', async () => {
  const ctx = await setup();
  byClass(ctx.root, 'stat-button')[0].click();
  const text = () => plain(textOf(ctx.dialog()));
  assert.match(text(), /1 200 ₸ на 10\.12\.2026 · за период {1,2}\+300 ₸/);
  const row = byClass(ctx.dialog(), 'day-row').find((n) => textOf(n).startsWith('2 декабря'));
  assert.match(plain(textOf(row)), /2 декабря, ср −150 ₸ 750 ₸/);
  row.click();
  assert.match(plain(textOf(byClass(ctx.dialog(), 'line-read')[0])), /750 ₸ 2 декабря, ср/);
  assert.match(plain(textOf(byClass(ctx.dialog(), 'day-operations')[0])), /Операция d1 Продукты −150,00 ₸/);
  const period = all(ctx.dialog(), (n) => n.tagName === 'select')[0];
  period.value = '2026-11';
  fire(period, 'change');
  assert.match(text(), /900 ₸ на 30\.11\.2026/);
  ctx.section.destroy();

  const accounts = await setup({ mount: mountAccountsSection });
  byClass(accounts.root, 'acc-open-days')[0].click();
  assert.match(plain(textOf(accounts.dialog())), /Kaspi ·· 4417: остаток по дням.*1 200 ₸ на 10\.12\.2026/);
  accounts.section.destroy();
});

test('замечания в окне: расхождение выписок и счёт, с которого начинается общий остаток', async () => {
  const ctx = await setup({ imports: [PERIODS[0], { ...PERIODS[1], StatementBalance: 60000 }], transactions: [...ROWS, opening('2026-12-08', 10000)] });
  byClass(ctx.root, 'stat-button')[0].click();
  const period = all(ctx.dialog(), (n) => n.tagName === 'select')[0];
  period.value = '';
  fire(period, 'change');
  assert.match(plain(textOf(ctx.dialog())), /Общий остаток известен с 08\.12\.2026: раньше нет данных по счёту «Наличные»/);
  assert.match(plain(textOf(ctx.dialog())), /Kaspi ·· 4417: остаток на 30\.11\.2026 не сошёлся с операциями после него на 600 ₸/);
  const own = all(ctx.dialog(), (n) => n.tagName === 'select')[1];
  own.value = BANK;
  fire(own, 'change');
  assert.match(plain(textOf(byClass(ctx.dialog(), 'day-row').find((n) => textOf(n).startsWith('1 декабря')))), /−600 ₸ · расхождение с выпиской/);
  ctx.section.destroy();
});

test('пустая таблица — приглашение загрузить выписку; сбой — «Повторить»; остаток неизвестен — прочерк', async () => {
  const empty = await setup({ transactions: [], imports: [] });
  assert.match(empty.text(), /Здесь появятся ваши деньги/);
  assert.equal(all(empty.root, (n) => n.tagName === 'a')[0].attrs.href, '#import');
  empty.section.destroy();
  const broken = await setup({ intercept: () => Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) });
  assert.match(broken.text(), /Не удалось загрузить данные.*Повторить/);
  broken.section.destroy();
  const bare = await setup({ imports: [] });
  assert.match(bare.text(), /Остаток на счетах — остаток неизвестен/);
  byClass(bare.root, 'stat-button')[0].click();
  assert.match(textOf(bare.dialog()), /ни в одной загруженной выписке его нет/);
  bare.section.destroy();
});

test('«Операции»: show задаёт счёт, период, тип и категорию и сбрасывает остальное', async () => {
  const ctx = await setup({ mount: mountOperationsSection });
  ctx.section.show({ accounts: [BANK], month: '2026-12', type: 'Expense', category: 'food' });
  assert.match(ctx.text(), /Найдено операций: 1/);
  ctx.section.show({ month: '2026-11' });
  assert.match(ctx.text(), /Найдено операций: 3/);
  ctx.section.destroy();
});

// ---------- связь с остальным ----------

test('связка: одновременные чтения листа общие, после записи лист читается заново', async () => {
  const server = tableOf();
  const link = linkOf(server);
  const reads = () => server.log.filter((entry) => entry.kind === 'valuesGet' && decodeURIComponent(entry.url).includes('Transactions')).length;
  const [first, second] = await Promise.all([link.loadTransactions(), link.loadReview()]);
  assert.equal(first.rows.length, second.rows.length);
  assert.equal(reads(), 1);
  await link.loadTransactions();
  assert.equal(reads(), 2, 'готовый ответ не хранится');
  const old = link.loadTransactions();
  const saving = link.editor.saveAccount({ account: { bank: 'Kaspi', accountId: 'KZ00TEST4417', currency: 'KZT' }, expected: { name: '', active: true }, next: { name: 'Карта', active: true }, operationId: 'op-1', now: new Date(T0) }).catch(() => {});
  const fresh = link.loadTransactions();
  await Promise.all([old, saving, fresh]);
  assert.ok(reads() >= 4, 'чтение, начатое до записи, новым запросам не отдаётся');
});

test('каркас: «Главная» — стартовый экран; переход в «Операции» передаёт фильтры один раз; число «Требуют проверки» приходит', async () => {
  const listeners = new Set();
  const win = { location: { hash: '' }, scrollTo() {}, addEventListener: (type, fn) => { if (type === 'hashchange') listeners.add(fn); }, removeEventListener() {} };
  const auth = { getState: () => ({ status: 'signed_in', expiresAt: null }), getAccessToken: () => 'tok', subscribe: () => () => {}, signIn: async () => {}, signOut: async () => {} };
  const link = { getApi: () => ({ inspectSpreadsheet: async () => ({ status: 'READY', sheets: [] }) }), loadTransactions: async () => ({ rows: [] }), loadReview: async () => ({}), editor: {} };
  const log = [];
  let home = null;
  let review = null;
  const root = new FakeEl('div');
  const app = startApp({
    root, auth, link, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, windowRef: win,
    sections: {
      mountHome: (options) => { home = options; return { reload: () => log.push('home'), setReview: (total) => log.push(total), destroy() {} }; },
      mountReview: (options) => { review = options; return { reload() {}, apply() {}, destroy() {} }; },
      mountOperations: () => ({ reload() {}, show: (filters) => log.push(filters), destroy() {} }),
    },
  });
  await settle();
  assert.equal(root.find((n) => n.tagName === 'a' && n.attrs['aria-current'] === 'page').attrs.href, '#home');
  review.onCount(4);
  const go = (hash) => { win.location.hash = hash; for (const fn of [...listeners]) fn(); };
  home.openOperations({ month: '2026-12' });
  go('#operations');
  go('#home');
  go('#operations');
  assert.deepEqual(log, [4, { month: '2026-12' }, 'home']);
  app.stop();
});
