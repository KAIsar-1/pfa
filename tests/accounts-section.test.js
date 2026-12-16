// QUEUE-18 (W53–W57): экран «Счета», траты наличными и снятия — через настоящую связку createSheetsLink
// и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { accountViews, balanceTotals, tailOf } from '../ui/accounts-model.js';
import { mountAccountsSection, cardStyle, groupMultiCurrency } from '../ui/accounts-section.js';
import { startApp } from '../ui/app.js';
import { todayOf } from '../ui/cash-form.js';
import { accountLabels, toItem } from '../ui/operations-model.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { mountReviewSection } from '../ui/review-section.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-11-01T09:00:00.000Z';
const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const txValues = (id, o = {}) => ({
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Description: 'Магазин', NormalizedDescription: 'магазин', Amount: 100000, Currency: 'KZT',
  Direction: 'Debit', Type: 'Expense', CategoryID: 'food', Fingerprint: 'f', ImportID: 'IMP', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...o,
});
const imp = (id, o = {}) => ({ ImportID: id, Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Filename: `${id}.pdf`, ImportStatus: 'Completed', PeriodStart: '2026-11-01', PeriodEnd: '2026-11-30', StatementBalance: 5000000, CreatedAt: T0, ...o });
const opening = (o = {}) => txValues('cash-opening', { Bank: 'Наличные', AccountID: 'cash', ImportID: '', Type: 'OpeningBalance', Direction: 'Credit', CategoryID: '', Amount: 1000000, Date: '2026-11-01', Description: 'Остаток на начало', ...o });
const cashAccount = (o = {}) => ({ AccountID: 'cash', Bank: 'Наличные', AccountName: '', Currency: 'KZT', IsActive: true, ...o });
const withdrawal = (o = {}) => txValues('W', { Description: 'Банкомат ТЕСТ', NormalizedDescription: 'банкомат тест', Type: 'Transfer', CategoryID: '', Amount: 2000000, Date: '2026-11-10', ...o });
const item = (values, index) => toItem({ rowNumber: index + 2, values });

const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type, event) => { for (const fn of node.listeners[type] ?? []) fn(event); };

async function setup({ transactions = [txValues('A')], imports = [imp('IMP')], accounts = [], screen = 'accounts', intercept = null, oldAccounts = false } = {}) {
  const grids = readyGrids();
  if (oldAccounts) grids.Accounts[0] = grids.Accounts[0].slice(0, -1); // таблица до 16.12.2026: без CreditLimit
  grids.Transactions.push(...transactions.map((v) => rowOf('Transactions', v)));
  grids.Categories.push(...STARTER_CATEGORIES.map((v) => rowOf('Categories', v)));
  grids.ImportLog.push(...imports.map((v) => rowOf('ImportLog', v)));
  grids.Accounts.push(...accounts.map((v) => rowOf('Accounts', v).slice(0, grids.Accounts[0].length)));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url), init) ?? server.fetchImpl(url, init);
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl, sleep: async () => {} });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl, createApi: () => api });
  const root = new FakeEl('div');
  const actionsRoot = new FakeEl('div');
  const opened = [];
  const common = { root, actionsRoot, documentRef: fakeDocument(), windowRef: null, editor: link.editor, loadTransactions: link.loadTransactions };
  const section = screen === 'accounts' ? mountAccountsSection({ ...common, openOperations: (filters) => opened.push(filters) })
    : screen === 'review' ? mountReviewSection({ ...common, loadReview: link.loadReview, resolveDuplicate: link.resolveDuplicate })
      : mountOperationsSection(common);
  await settle();
  const saved = async () => {
    await settle();
    for (let i = 0; i < 500 && textOf(root).includes('Сохраняем'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
  };
  const dialogs = () => all(root, (n) => n.tagName === 'dialog');
  const button = (text, node = dialogs().at(-1) ?? root) => {
    const found = all(node, (n) => n.tagName === 'button' && textOf(n).includes(text));
    assert.ok(found.length, `нет кнопки «${text}»: ${textOf(node)}`);
    return found[0];
  };
  return {
    root, actionsRoot, section, server, link, opened, dialogs, button,
    press: async (text, node) => { button(text, node).click(); await saved(); },
    type: (label, value) => {
      const node = all(dialogs().at(-1), (n) => n.tagName === 'label' && textOf(n).startsWith(label))[0].find((n) => n.tagName === 'input');
      node.value = value;
      fire(node, 'input');
    },
    cards: () => all(root, (n) => hasClass(n, 'acc')),
    reviewCards: () => all(root, (n) => hasClass(n, 'review-card')),
    rows: () => all(root, (n) => hasClass(n, 'operation-item')),
    toast: () => all(root, (n) => hasClass(n, 'toast'))[0] ?? null,
    sheet: async (name) => (await api.readSheet(name)).rows.map(({ values }) => values),
    cell: async (id) => (await api.readSheet('Transactions')).rows.find(({ values }) => values.TransactionID === id)?.values,
  };
}
const plain = (text) => text.replaceAll(' ', ' ');

// ---------- модель ----------

test('W54: остаток — из выписки с поздней датой конца; отменённые, незавершённые и «отмена не доведена» не считаются', () => {
  const imports = [
    imp('OLD', { PeriodEnd: '2026-10-31', StatementBalance: 1 }), imp('GOOD', { StatementBalance: 777 }),
    imp('C', { PeriodEnd: '2026-12-31', ImportStatus: 'Cancelled', StatementBalance: 2 }), imp('P', { PeriodEnd: '2026-12-31', ImportStatus: 'Processing', StatementBalance: 3 }),
    imp('HALF', { PeriodEnd: '2026-12-31', StatementBalance: 4 }),
  ];
  const [view] = accountViews([txValues('A')].map(item), { imports, events: [{ Reason: 'Отмена импорта HALF' }], accounts: [] });
  assert.deepEqual([view.balance, view.lastImport.ImportID], [{ minor: 777, date: '30.11.2026' }, 'GOOD']);
});

test('W54: одинаковый конец периода — берётся загруженная позже; нет остатка — так и сказано, в итог не входит', () => {
  const imports = [imp('A', { StatementBalance: 10, CreatedAt: '2026-12-05T00:00:00.000Z' }), imp('B', { StatementBalance: 20, CreatedAt: '2026-12-06T00:00:00.000Z' })];
  assert.equal(accountViews([], { imports })[0].balance.minor, 20);
  assert.equal(accountViews([], { imports: imports.toReversed() })[0].balance.minor, 20);
  const views = accountViews([], { imports: [imp('A', { StatementBalance: null })] });
  assert.deepEqual([views[0].balance.minor, balanceTotals(views).unknown, balanceTotals(views).totals.size], [null, 1, 0]);
});

test('W53: валюты не складываются; скрытый счёт не входит в итог, но его расходы посчитаны', () => {
  const usd = { AccountID: 'KZ00TEST0840', Currency: 'USD' };
  const items = [txValues('A'), txValues('B', usd), txValues('C', { AccountID: 'KZ00TEST9001', Bank: 'Halyk' })].map(item);
  const imports = [imp('IMP'), imp('U', { AccountID: 'KZ00TEST0840', StatementBalance: 300 }), imp('H', { Bank: 'Halyk', AccountID: 'KZ00TEST9001', StatementBalance: 900 })];
  const views = accountViews(items, { imports, accounts: [{ Bank: 'Halyk', AccountID: 'KZ00TEST9001', AccountName: 'Старый', Currency: 'KZT', IsActive: false }] });
  assert.deepEqual([...balanceTotals(views).totals], [['KZT', 5000000], ['USD', 300]]);
  const hidden = views.at(-1);
  assert.deepEqual([hidden.label, hidden.active, hidden.expense], ['Старый', false, 100000]);
});

test('W55: подпись счёта — своё название; скрытый нигде не называется; одинаковые названия различимы', () => {
  const items = [txValues('A'), txValues('B', { AccountID: 'KZ00TEST9001' }), opening()].map(item);
  const row = (AccountID, AccountName, IsActive = true) => ({ Bank: 'Kaspi', AccountID, AccountName, IsActive });
  assert.deepEqual([...accountLabels(items, [row('KZ00TEST4417', 'Зарплатная'), row('KZ00TEST9001', 'Тайный', false)]).values()].sort(), ['Зарплатная', 'Наличные', 'Скрытый счёт']);
  const same = [...accountLabels(items.slice(0, 2), [row('KZ00TEST4417', 'Мой'), row('KZ00TEST9001', 'Мой')]).values()];
  assert.equal(new Set(same).size, 2);
});

// ---------- экран «Счета» ----------

test('W53: карточки, итог, период и переход к операциям счёта', async () => {
  const ctx = await setup({ transactions: [txValues('A'), txValues('B', { Date: '2026-10-05', Amount: 700 })] });
  const text = plain(textOf(ctx.root));
  assert.match(text, /Всего на счетах 50 000,00 ₸/);
  assert.match(text, /Kaspi ·· 4417.*по выписке от 30\.11\.2026.*Доходы 0,00 ₸ Расходы −1 000,00 ₸/);
  assert.ok(hasClass(ctx.cards()[0], 'bank-kaspi'), 'счёт Kaspi — своё оформление');
  const select = all(ctx.root, (n) => n.tagName === 'select')[0];
  select.value = '';
  fire(select, 'change');
  assert.match(plain(textOf(ctx.cards()[0])), /Расходы −1 007,00 ₸/);
  ctx.cards()[0].find((n) => n.tagName === 'a').click();
  assert.deepEqual(ctx.opened, [{ accounts: ['Kaspi|KZ00TEST4417'] }]);
  ctx.section.destroy();
  assert.equal(ctx.actionsRoot.children.length, 0);
});

test('W55: переименовать, скрыть и вернуть; скрытый без ссылки на операции; «Отменить» работает', async () => {
  const ctx = await setup();
  const open = () => ctx.cards()[0].find((n) => n.tagName === 'button').click();
  open();
  ctx.type('Название', '  Зарплатная  карта ');
  await ctx.press('Сохранить');
  assert.match(textOf(ctx.cards()[0]), /Зарплатная карта.*Kaspi ·· 4417 · KZT/);
  open();
  await ctx.press('Скрыть счёт');
  assert.match(textOf(ctx.cards()[0]), /Скрыт/);
  assert.equal(ctx.cards()[0].find((n) => n.tagName === 'a'), null);
  assert.match(textOf(ctx.root), /Всего на счетах —/);
  await ctx.press('Отменить', ctx.toast());
  assert.doesNotMatch(textOf(ctx.cards()[0]), /Скрыт/);
  assert.deepEqual((await ctx.sheet('Accounts')).map((v) => [v.AccountID, v.AccountName, v.IsActive]), [['KZ00TEST4417', 'Зарплатная карта', true]]);
  assert.ok((await ctx.sheet('ChangeLog')).every((event) => event.EntityType === 'Account'));
  ctx.section.destroy();
});

test('W55: чужое название занять нельзя; таблица при этом не меняется', async () => {
  const ctx = await setup({ transactions: [txValues('A'), txValues('B', { Bank: 'Halyk', AccountID: 'KZ00TEST9001' })], accounts: [{ Bank: 'Halyk', AccountID: 'KZ00TEST9001', AccountName: 'Копилка', Currency: 'KZT', IsActive: true }] });
  ctx.cards().find((card) => textOf(card).includes('4417')).find((n) => n.tagName === 'button').click();
  for (const name of ['копилка', 'Наличные']) {
    ctx.type('Название', name);
    await ctx.press('Сохранить');
    assert.match(textOf(ctx.dialogs()[0]), /Счёт с таким названием уже есть/);
  }
  assert.equal(ctx.server.writes().length, 0);
  ctx.section.destroy();
});

test('пустая таблица: счетов нет, «+ Наличные» создаёт счёт с нулём; сбой загрузки — с «Повторить»', async () => {
  const ctx = await setup({ transactions: [], imports: [] });
  assert.match(textOf(ctx.root), /Счетов пока нет/);
  await ctx.press('+ Наличные', ctx.actionsRoot);
  await ctx.press('Создать счёт');
  assert.match(textOf(ctx.dialogs()[0]), /Если наличных нет, введите 0/);
  ctx.type('Сколько наличных', '0');
  await ctx.press('Создать счёт');
  assert.match(plain(textOf(ctx.cards()[0])), /Наличные.*0,00 ₸ По дням › по записанным операциям/);
  assert.ok(hasClass(ctx.cards()[0], 'bank-cash'), 'у наличных своё оформление');
  assert.equal(ctx.actionsRoot.children[0].hidden, true);
  ctx.section.destroy();
  const broken = await setup({ intercept: () => Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) });
  assert.match(textOf(broken.root), /Не удалось загрузить счета.*Повторить/);
  broken.section.destroy();
});

// ---------- траты ----------

async function fillSpending(ctx, sum, note = '') {
  ctx.type('Сумма', sum);
  await ctx.press('Выберите категорию');
  await ctx.press('Продукты');
  if (note) ctx.type('На что', note);
}

test('W56: трата из «Операций» без счёта: сначала счёт, потом форма; строка появляется сразу, «Отменить» исключает её', async () => {
  const ctx = await setup({ screen: 'operations' });
  await ctx.press('+ Трата', ctx.actionsRoot);
  ctx.type('Сколько наличных', '5 000');
  await ctx.press('Создать счёт');
  assert.equal(ctx.dialogs().length, 1);
  assert.match(plain(textOf(ctx.dialogs()[0])), /Трата наличными.*Сейчас наличных: 5 000,00 ₸/);
  await ctx.press('Сохранить');
  assert.match(textOf(ctx.dialogs()[0]), /Введите сумму больше нуля/);
  ctx.type('Сумма', '2500,50');
  assert.match(plain(textOf(ctx.dialogs()[0])), /Останется наличных: 2 499,50 ₸/);
  ctx.button('Сохранить и добавить ещё');
  all(ctx.dialogs()[0], (n) => n.textContent === 'Сохранить')[0].click();
  assert.match(textOf(ctx.dialogs()[0]), /Выберите категорию\./);
  await fillSpending(ctx, '2500,50', 'базар');
  all(ctx.dialogs()[0], (n) => n.textContent === 'Сохранить')[0].click();
  for (let i = 0; i < 4; i += 1) await settle();
  assert.equal(ctx.dialogs().length, 0);
  const row = ctx.rows().find((node) => textOf(node).includes('базар'));
  assert.match(plain(textOf(row)), /Продукты.*Наличные.*−2 500,50 ₸/);
  const saved = (await ctx.sheet('Transactions')).find((v) => v.Description === 'базар');
  assert.deepEqual([saved.Date, saved.Type, saved.ImportID, saved.Status], [todayOf(), 'Expense', null, 'Confirmed']);
  await ctx.press('Отменить', ctx.toast());
  assert.equal((await ctx.cell(saved.TransactionID)).Status, 'Archived');
  ctx.section.destroy();
});

test('W56: «Сохранить и добавить ещё» открывает новую форму с новым ключом; меньше нуля — предупреждение, но можно', async () => {
  const ctx = await setup({ transactions: [opening()], imports: [], accounts: [cashAccount()] });
  await ctx.press('+ Трата', ctx.cards()[0]);
  for (const sum of ['100', '20 000']) {
    await fillSpending(ctx, sum);
    if (sum !== '100') assert.match(plain(textOf(ctx.dialogs()[0])), /остаток станет −10 100,00 ₸/);
    ctx.button('добавить ещё').click(); // двойное нажатие — одна трата
    await ctx.press('добавить ещё');
    assert.match(textOf(ctx.dialogs()[0]), /Записано:/);
  }
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  const rows = (await ctx.sheet('Transactions')).filter((v) => v.TransactionID.startsWith('cash-out-'));
  assert.equal(new Set(rows.map((v) => v.TransactionID)).size, 2);
  assert.match(plain(textOf(ctx.cards()[0])), /−10 100,00 ₸/);
  ctx.section.destroy();
});

test('W58: сбой записи траты — «Повторить» доводит её, вторая не появляется', async () => {
  let fail = false;
  const ctx = await setup({ transactions: [opening()], imports: [], accounts: [cashAccount()], intercept: (url, init) => (fail && String(init?.body).includes('cash-out-') && !String(init?.body).includes('USER_CREATED') ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  await ctx.press('+ Трата', ctx.cards()[0]);
  await fillSpending(ctx, '100');
  fail = true;
  await ctx.press('добавить ещё');
  assert.match(textOf(ctx.dialogs()[0]), /Не удалось подтвердить запись/);
  fail = false;
  await ctx.press('Повторить');
  assert.equal((await ctx.sheet('Transactions')).filter((v) => v.TransactionID.startsWith('cash-out-')).length, 1);
  assert.equal((await ctx.sheet('ChangeLog')).length, 1);
  ctx.section.destroy();
});

test('W57: в карточке траты меняются сумма, дата и описание; у выписки полей нет; остаток на начало не исключается', async () => {
  const spending = txValues('cash-out-00000001', { Bank: 'Наличные', AccountID: 'cash', ImportID: '', Description: 'Обед', NormalizedDescription: 'обед', Date: '2026-11-20' });
  const ctx = await setup({ screen: 'operations', transactions: [opening(), spending, txValues('A')], accounts: [cashAccount()] });
  ctx.rows().find((row) => textOf(row).includes('Обед')).click();
  ctx.type('Сумма', '1 500');
  ctx.type('Дата', '2026-11-21');
  ctx.type('На что', 'Ужин');
  await ctx.press('Сохранить');
  const saved = await ctx.cell('cash-out-00000001');
  assert.deepEqual([saved.Amount, saved.Date, saved.Description, saved.NormalizedDescription], [150000, '2026-11-21', 'Ужин', 'ужин']);
  ctx.rows().find((row) => textOf(row).includes('Ужин')).click();
  assert.match(plain(textOf(ctx.dialogs()[0])), /Сумма: 1 000,00 ₸ → 1 500,00 ₸/);
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  ctx.rows().find((row) => textOf(row).includes('Магазин')).click();
  assert.equal(all(ctx.dialogs()[0], (n) => n.tagName === 'label' && textOf(n).startsWith('Сумма')).length, 0);
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  const start = ctx.rows().find((row) => textOf(row).includes('Остаток на начало'));
  assert.equal(start.find((n) => n.type === 'checkbox'), null);
  start.click();
  assert.equal(all(ctx.dialogs()[0], (n) => n.textContent === 'Исключить из учёта').length, 0);
  ctx.section.destroy();
});

// ---------- снятие ----------

test('W57: «Перевести на „Наличные“» в проверке связывает снятие; «Отменить» убирает деньги со счёта', async () => {
  const ctx = await setup({ screen: 'review', transactions: [opening(), withdrawal(), txValues('H', { Bank: 'Halyk', AccountID: 'KZ00TEST9001', Direction: 'Credit', Type: 'Income', CategoryID: 'salary', Amount: 2000000, Date: '2026-11-10' })], accounts: [cashAccount()] });
  const [card] = ctx.reviewCards();
  assert.match(textOf(card), /Снятие\?.*Между своими счетами.*Это расход.*Перевести на «Наличные»/);
  await ctx.press('Перевести на', card);
  const leg = await ctx.cell('cash-in-W');
  assert.deepEqual([leg.Status, leg.Amount, leg.TransferID === (await ctx.cell('W')).TransferID], ['Confirmed', 2000000, true]);
  assert.equal(ctx.reviewCards().length, 0);
  await ctx.press('Отменить', ctx.toast());
  assert.deepEqual([(await ctx.cell('cash-in-W')).Status, (await ctx.cell('W')).TransferID], ['Archived', null]);
  assert.equal(ctx.reviewCards().length, 1);
  await ctx.press('Перевести на', ctx.reviewCards()[0]);
  assert.equal((await ctx.cell('cash-in-W')).Status, 'Confirmed');
  assert.equal((await ctx.sheet('Transactions')).length, 4);
  ctx.section.destroy();
});

test('W57: счёта нет — проверка сначала создаёт его и сразу переводит снятие; старое снятие остаток не меняет', async () => {
  const ctx = await setup({ screen: 'review', transactions: [withdrawal()] });
  await ctx.press('Перевести на', ctx.reviewCards()[0]);
  ctx.type('Сколько наличных', '300');
  await ctx.press('Создать счёт');
  for (let i = 0; i < 4; i += 1) await settle();
  assert.equal((await ctx.cell('cash-in-W'))?.Status, 'Confirmed');
  assert.match(textOf(ctx.toast()), /Остаток не изменился/);
  ctx.section.destroy();
});

test('W57: «Снять связь» в карточке исключает зачисление; вернуть его отдельно нельзя', async () => {
  const ctx = await setup({ screen: 'operations', transactions: [opening(), withdrawal()], accounts: [cashAccount()] });
  const open = () => ctx.rows().find((row) => textOf(row).includes('Банкомат')).click();
  open();
  await ctx.press('Перевести на «Наличные»');
  assert.ok(ctx.rows().some((row) => textOf(row).includes('Снятие наличных')));
  open();
  await ctx.press('Снять связь');
  assert.equal((await ctx.cell('cash-in-W')).Status, 'Archived');
  const box = all(ctx.root, (n) => n.tagName === 'label' && textOf(n).includes('Показать исключённые'))[0].find((n) => n.tagName === 'input');
  box.checked = true;
  fire(box, 'change');
  ctx.rows().find((row) => textOf(row).includes('Снятие наличных')).click();
  assert.match(textOf(ctx.dialogs()[0]), /откройте снятие и переведите/);
  assert.equal(all(ctx.dialogs()[0], (n) => n.textContent === 'Вернуть в учёт').length, 0);
  ctx.section.destroy();
});

test('W55: скрытый счёт в «Операциях» без названия и номера, в фильтре его нет, операции и итоги на месте', async () => {
  const ctx = await setup({ screen: 'operations', transactions: [txValues('A'), txValues('B', { Bank: 'Halyk', AccountID: 'KZ00TEST9001', Description: 'Аптека' })], accounts: [{ Bank: 'Halyk', AccountID: 'KZ00TEST9001', AccountName: 'Тайный', Currency: 'KZT', IsActive: false }] });
  assert.equal(ctx.rows().length, 2);
  assert.match(plain(textOf(ctx.root)), /Расходы −2 000,00 ₸/);
  assert.match(textOf(ctx.root), /Скрытый счёт/);
  ctx.rows().find((row) => textOf(row).includes('Аптека')).click();
  assert.doesNotMatch(textOf(ctx.dialogs()[0]), /Halyk|9001|Тайный/);
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  await ctx.press('Все счета', ctx.root);
  assert.doesNotMatch(textOf(ctx.dialogs()[0]), /Halyk|Скрытый|Тайный/);
  ctx.section.destroy();
});

// ---------- каркас ----------

test('каркас: «Счета» — ссылка меню; «Операции» в карточке счёта открывают список с фильтром по нему', async () => {
  const listeners = new Set();
  const win = { location: { hash: '#accounts' }, scrollTo() {}, addEventListener: (type, fn) => { if (type === 'hashchange') listeners.add(fn); }, removeEventListener: (type, fn) => listeners.delete(fn) };
  const auth = { getState: () => ({ status: 'signed_in', expiresAt: null }), getAccessToken: () => 'tok', subscribe: () => () => {}, signIn: async () => {}, signOut: async () => {} };
  const log = [];
  const link = { getApi: () => ({ inspectSpreadsheet: async () => ({ status: 'READY', sheets: [] }) }), loadTransactions: async () => ({ rows: [] }), editor: {} };
  const root = new FakeEl('div');
  let accounts = null;
  const app = startApp({
    root, auth, link, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, windowRef: win,
    sections: {
      mountAccounts: (options) => { accounts = options; return { reload: () => log.push('accounts'), destroy() {} }; },
      mountOperations: () => ({ reload() {}, show: (filters) => log.push(filters), destroy() {} }),
    },
  });
  await settle();
  assert.ok(accounts, 'раздел подключён');
  const current = root.find((n) => n.tagName === 'a' && n.attrs['aria-current'] === 'page');
  assert.equal(current.attrs.href, '#accounts');
  const go = (hash) => { win.location.hash = hash; for (const fn of [...listeners]) fn(); };
  accounts.openOperations({ accounts: ['Kaspi|1'] });
  go('#operations');
  go('#accounts');
  go('#operations');
  assert.deepEqual(log, [{ accounts: ['Kaspi|1'] }, 'accounts'], 'фильтр применяется один раз');
  app.stop();
});

test('оформление карточки: банк по названию, наличные отдельно, неизвестный банк — обычное', () => {
  assert.equal(cardStyle({ bank: 'Kaspi' }), 'kaspi');
  assert.equal(cardStyle({ bank: 'Jusan Bank' }), 'other', 'свой вид — вместе с парсером банка');
  assert.equal(cardStyle({ bank: 'Halyk Bank' }), 'halyk');  assert.equal(cardStyle({ bank: 'Kaspi', isCash: true }), 'cash');
  assert.equal(cardStyle({ bank: 'Неизвестный' }), 'other');
  assert.equal(cardStyle({}), 'other');
});

test('Freedom: у счёта Freedom своё оформление карточки', () => {
  assert.equal(cardStyle({ bank: 'Freedom', isCash: false }), 'freedom-super', 'без выписки — Super Card');
  assert.equal(cardStyle({ bank: 'Freedom', isCash: false, lastImport: { ParserVersion: 'freedom-supercard/1.1' } }), 'freedom-super');
  assert.equal(cardStyle({ bank: 'Freedom', isCash: false, lastImport: { ParserVersion: 'freedom-deposit/1.1' } }), 'freedom-deposit');
  assert.equal(cardStyle({ bank: 'Kaspi', isCash: false }), 'kaspi');
  assert.equal(cardStyle({ bank: 'Jusan', isCash: false }), 'other');
});

test('Freedom: счета в тенге и долларах — одна карточка, доллары строкой ниже; Kaspi не объединяется', () => {
  const v = (bank, currency, key = `${bank}|${currency}`) => ({ key, bank, currency, isCash: false, active: true });
  const views = [v('Freedom', 'USD'), v('Freedom', 'KZT'), v('Kaspi', 'KZT'), v('Kaspi', 'USD')];
  const { cards, extras } = groupMultiCurrency(views);
  assert.deepEqual(cards.map((c) => c.key), ['Freedom|KZT', 'Kaspi|KZT', 'Kaspi|USD']);
  assert.deepEqual(extras.get('Freedom|KZT').map((c) => c.key), ['Freedom|USD']);
  const two = groupMultiCurrency([v('Freedom', 'KZT', 'a'), v('Freedom', 'KZT', 'b'), v('Freedom', 'USD', 'c')]);
  assert.equal(two.cards.length, 3, 'два тенговых счёта Freedom — не группируем');
});

test('Freedom: в подписи счёта последние цифры номера, без кода валюты', () => {
  assert.equal(tailOf('KZ00FAKE000000001234KZT'), '1234');
  assert.equal(tailOf('KZ00TEST4417'), '4417');
});

test('Счета: где больше денег, тот выше; подпись — окончание карты из шапки выписки', async () => {
  const ctx = await setup({
    transactions: [txValues('A'), txValues('B', { AccountID: 'KZ00TEST9001', ImportID: 'IMP2' }), opening({ Amount: 9000000 })],
    imports: [imp('IMP', { ParserVersion: 'kaspi-gold/0.2.0;card=4110' }), imp('IMP2', { AccountID: 'KZ00TEST9001', StatementBalance: 7000000 })],
  });
  const names = ctx.cards().map((card) => all(card, (n) => hasClass(n, 'acc-name'))[0].textContent);
  assert.deepEqual(names, ['Наличные', 'Kaspi ·· 9001', 'Kaspi *4110'], 'по остатку: 90 000 > 70 000 > 50 000');
  ctx.section.destroy();
});

test('Freedom: две карты (Super Card с долларами и Deposit card) — группируются по файлу выписки', () => {
  const v = (key, currency, hash) => ({ key, bank: 'Freedom', currency, isCash: false, active: true, lastImport: { FileHash: hash } });
  const { cards, extras } = groupMultiCurrency([v('super-kzt', 'KZT', 'h1'), v('super-usd', 'USD', 'h1'), v('deposit', 'KZT', 'h2')]);
  assert.deepEqual(cards.map((c) => c.key), ['super-kzt', 'deposit']);
  assert.deepEqual(extras.get('super-kzt').map((c) => c.key), ['super-usd']);
});

test('кредитка: остаток — доступная сумма минус лимит из карточки счёта; лимит можно поменять; старая таблица без столбца CreditLimit', async () => {
  const credit = { Bank: 'Home Credit', AccountID: 'KZ00FAKE0000000009', ImportID: 'HC' };
  const ctx = await setup({
    transactions: [txValues('A', credit)],
    imports: [imp('HC', { ...credit, ParserVersion: 'homecredit-credit/1.0;card=5220', StatementBalance: 7700000 })],
    oldAccounts: true,
  });
  // Лист Accounts прежней таблицы: без заголовка CreditLimit.
  const card = () => ctx.cards().find((c) => /Home Credit/.test(textOf(c)));
  assert.match(textOf(card()), /укажите кредитный лимит/);
  card().find((n) => n.tagName === 'button').click();
  assert.match(textOf(ctx.dialogs().at(-1)), /Доступно по выписке/);
  ctx.type('Кредитный лимит', '100 000');
  await ctx.press('Сохранить');
  assert.match(textOf(card()).replace(/\u00a0/g, ' '), /−23 000,00 ₸/, '77 000 − 100 000');
  assert.match(textOf(card()), /долг по выписке/);
  assert.deepEqual((await ctx.sheet('Accounts')).map((v) => [v.AccountID, Number(v.CreditLimit)]), [['KZ00FAKE0000000009', 10000000]]);
  card().find((n) => n.tagName === 'button').click();
  ctx.type('Кредитный лимит', '150000');
  await ctx.press('Сохранить');
  assert.match(textOf(card()).replace(/\u00a0/g, ' '), /−73 000,00 ₸/);
  card().find((n) => n.tagName === 'button').click();
  ctx.type('Кредитный лимит', 'много');
  await ctx.press('Сохранить');
  assert.match(textOf(ctx.dialogs().at(-1)), /Лимит — сумма в тенге/);
  ctx.section.destroy();
});

test('Home Credit: кредитка Озен — свой вид по ParserVersion последней выписки; дебетовая и без выписки — обычный', () => {
  assert.equal(cardStyle({ bank: 'Home Credit', isCash: false }), 'homecredit', 'без выписки');
  assert.equal(cardStyle({ bank: 'Home Credit', isCash: false, lastImport: { ParserVersion: 'homecredit-debit/1.0;card=4110' } }), 'homecredit');
  assert.equal(cardStyle({ bank: 'Home Credit', isCash: false, lastImport: { ParserVersion: 'homecredit-credit/1.0;card=5220' } }), 'homecredit-ozen');
  assert.equal(cardStyle({ bank: 'Home Credit', isCash: false, lastImport: { ParserVersion: 'homecredit/1.0' } }), 'homecredit', 'слово homecredit само по себе не кредитка');
});

test('общий остаток: кредитка по умолчанию не входит, долг отдельной строкой; переключатель в карточке счёта меняет это', async () => {
  const credit = { Bank: 'Home Credit', AccountID: 'KZ00FAKE0000000009', ImportID: 'HC' };
  const ctx = await setup({
    transactions: [txValues('A'), txValues('B', credit)],
    imports: [imp('IMP'), imp('HC', { ...credit, ParserVersion: 'homecredit-credit/1.0', StatementBalance: 7700000 })],
    accounts: [{ ...credit, AccountName: '', Currency: 'KZT', IsActive: true, CreditLimit: 10000000 }],
    oldAccounts: false,
  });
  const totals = () => textOf(all(ctx.root, (n) => hasClass(n, 'acc-totals'))[0]).replace(/\u00a0/g, ' ');
  assert.match(totals(), /Всего на счетах\s*50 000,00 ₸/, 'только Kaspi');
  assert.match(totals(), /Долг по кредиткам: −23 000,00 ₸/);
  const card = () => ctx.cards().find((c) => /Home Credit/.test(textOf(c)));
  card().find((n) => n.tagName === 'button').click();
  const box = all(ctx.dialogs().at(-1), (n) => n.tagName === 'input' && n.type === 'checkbox')[0];
  assert.equal(box.checked, false, 'у кредитки по умолчанию выключено');
  box.checked = true;
  await ctx.press('Сохранить');
  assert.match(totals(), /Всего на счетах\s*27 000,00 ₸/, '50 000 − 23 000');
  assert.doesNotMatch(totals(), /Долг по кредиткам/);
  assert.deepEqual((await ctx.sheet('Accounts')).map((v) => [v.AccountID, String(v.InTotal)]), [['KZ00FAKE0000000009', 'true']]);
  await ctx.press('Отменить', ctx.toast());
  assert.match(totals(), /Долг по кредиткам/);
  ctx.section.destroy();
});

test('общий остаток: обычный счёт можно исключить, его остаток виден отдельной строкой', () => {
  const v = (key, minor, o = {}) => ({ key, currency: 'KZT', active: true, isCredit: false, inTotal: true, balance: { minor }, ...o });
  const r = balanceTotals([v('a', 1000), v('b', 500, { inTotal: false }), v('c', -300, { isCredit: true, inTotal: false }), v('d', null, { inTotal: false })]);
  assert.equal(r.totals.get('KZT'), 1000);
  assert.equal(r.outside.get('KZT'), 500);
  assert.equal(r.debt.get('KZT'), -300);
  assert.equal(r.unknown, 0, 'счёт вне общего остатка не считается «неизвестным»');
});
