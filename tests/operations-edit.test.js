// QUEUE-16 (W42–W46): раздел «Операции» целиком — карточка, выбор нескольких, отмена — через настоящую связку
// createSheetsLink и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => rowOf('Transactions', {
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Description: 'Магазин', NormalizedDescription: 'магазин', Amount: 1000, Currency: 'KZT',
  Direction: 'Debit', Type: 'Expense', Fingerprint: 'f', ImportID: 'IMP', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...overrides,
});
const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type, event) => { for (const fn of node.listeners[type] ?? []) fn(event); };

async function setup({ transactions, categories = STARTER_CATEGORIES, imports = [['IMP', 'Completed']], intercept = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  grids.Categories.push(...categories.map((row) => rowOf('Categories', row)));
  grids.ImportLog.push(...imports.map(([ImportID, ImportStatus]) => rowOf('ImportLog', { ImportID, ImportStatus, Filename: 'a.pdf' })));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url)) ?? server.fetchImpl(url, init);
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl, sleep: async () => {} });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl, createApi: () => api });
  const root = new FakeEl('div');
  const section = mountOperationsSection({ root, documentRef: fakeDocument(), windowRef: null, loadTransactions: link.loadTransactions, editor: link.editor });
  await settle();
  // Ключи записей считает пул потоков: под нагрузкой ответ может прийти позже, чем закончится settle().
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
    root, section, server, dialogs, button,
    input: (label, node = dialogs().at(-1)) => all(node, (n) => n.tagName === 'label' && textOf(n).includes(label))[0].find((n) => n.tagName === 'input'),
    press: async (text, node) => { button(text, node).click(); await saved(); },
    rows: () => all(root, (n) => hasClass(n, 'operation-item')),
    toast: () => all(root, (n) => hasClass(n, 'toast'))[0] ?? null,
    cell: async (id) => (await api.readSheet('Transactions')).rows.find(({ values }) => values.TransactionID === id).values,
    events: async () => (await api.readSheet('ChangeLog')).rows.map(({ values }) => values),
  };
}
const checks = (ctx) => ctx.rows().map((row) => row.find((n) => n.tagName === 'input'));

test('карточка: категория и комментарий сохраняются, видны в списке и истории; «Отменить» возвращает прежнее', async () => {
  const ctx = await setup({ transactions: [tx('A')] });
  ctx.rows()[0].click();
  assert.equal(ctx.dialogs().length, 1);
  await ctx.press('Без категории');
  await ctx.press('Продукты');
  ctx.input('Комментарий').value = '  к  ужину ';
  await ctx.press('Сохранить');
  assert.equal(ctx.dialogs().length, 0);
  const saved = await ctx.cell('A');
  assert.deepEqual([saved.CategoryID, saved.Comment, saved.Amount, saved.Description], ['food', 'к ужину', 1000, 'Магазин']);
  assert.match(textOf(ctx.rows()[0]), /Продукты/);
  ctx.rows()[0].click();
  assert.match(textOf(ctx.dialogs()[0]), /Категория: без категории → Продукты/);
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  await ctx.press('Отменить', ctx.toast());
  const undone = await ctx.cell('A');
  assert.deepEqual([undone.CategoryID, undone.Comment], [null, null]);
  assert.match(textOf(ctx.toast()), /Изменение отменено/);
  ctx.section.destroy();
});

test('категорий нет: приложение предлагает список и пишет его только после согласия', async () => {
  const ctx = await setup({ transactions: [tx('A')], categories: [] });
  ctx.rows()[0].click();
  await ctx.press('Без категории');
  assert.match(textOf(ctx.dialogs().at(-1)), /пока нет категорий/);
  assert.equal(ctx.server.writes().length, 0);
  await ctx.press('Записать список');
  assert.equal(ctx.server.writes().length, 1);
  const field = ctx.dialogs().at(-1).find((n) => n.type === 'search');
  field.value = 'Подарки';
  fire(field, 'input');
  await ctx.press('Создать «Подарки»');
  assert.match(textOf(ctx.dialogs().at(-1)), /Подарки/);
  await ctx.press('Сохранить');
  assert.match(textOf(ctx.rows()[0]), /Подарки/);
  ctx.section.destroy();
});

test('«Изменить и похожие» не трогает поставленные вручную, пока это не отмечено', async () => {
  const ctx = await setup({ transactions: [tx('A', { Date: '2026-11-09' }), tx('B'), tx('C', { CategoryID: 'cafe' })] });
  ctx.rows()[0].click();
  assert.match(textOf(ctx.dialogs()[0]), /Изменить и похожие: 2.*Из них 1 с категорией, поставленной вручную/);
  await ctx.press('Без категории');
  await ctx.press('Продукты');
  ctx.input('похожие').checked = true;
  await ctx.press('Сохранить');
  assert.deepEqual([(await ctx.cell('A')).CategoryID, (await ctx.cell('B')).CategoryID, (await ctx.cell('C')).CategoryID], ['food', 'food', 'cafe']);
  assert.deepEqual((await ctx.events()).map((e) => [e.TransactionID, e.Reason]), [['A', 'USER_EDIT'], ['B', 'USER_EDIT_SIMILAR']]);
  ctx.section.destroy();
});

test('выбор нескольких: Shift берёт подряд, категория ставится одним запросом, выбор снимается', async () => {
  const ctx = await setup({ transactions: [tx('A', { Date: '2026-11-09' }), tx('B', { Date: '2026-11-08', CategoryID: 'cafe' }), tx('C', { Date: '2026-11-07' }), tx('D', { Date: '2026-11-06', Type: 'Transfer' })] });
  fire(checks(ctx)[0], 'click', { shiftKey: false });
  fire(checks(ctx)[3], 'click', { shiftKey: true });
  const bar = all(ctx.root, (n) => hasClass(n, 'selbar'))[0];
  assert.match(textOf(bar), /Выбрано: 4/);
  await ctx.press('Категория', all(ctx.root, (n) => hasClass(n, 'actbar'))[0]);
  await ctx.press('Транспорт');
  assert.match(textOf(ctx.dialogs()[0]), /Изменить у 3 операций на «Транспорт»\?.*Сейчас «Без категории» 2 Сейчас «Кафе» 1.*Пропустим: 1/);
  await ctx.press('Изменить у 3');
  assert.equal(ctx.server.writes().filter((entry) => entry.url.includes('/values:batchUpdate')).length, 1);
  assert.deepEqual([(await ctx.cell('C')).CategoryID, (await ctx.cell('D')).CategoryID], ['transport', null]);
  assert.equal(bar.hidden, true);
  ctx.section.destroy();
});

test('комментарий нескольким: добавить к существующему или заменить', async () => {
  for (const [mode, expected] of [['Добавить', 'старый; новый'], ['Заменить', 'новый']]) {
    const ctx = await setup({ transactions: [tx('A', { Date: '2026-11-09', Comment: 'старый' }), tx('B')] });
    for (const box of checks(ctx)) fire(box, 'click', {});
    await ctx.press('Комментарий', all(ctx.root, (n) => hasClass(n, 'actbar'))[0]);
    await ctx.press('Сохранить');
    assert.match(textOf(ctx.dialogs()[0]), /Введите комментарий/);
    ctx.dialogs()[0].find((n) => n.type === 'text').value = 'новый';
    ctx.input('Добавить').checked = mode === 'Добавить';
    ctx.input('Заменить').checked = mode === 'Заменить';
    await ctx.press('Сохранить');
    assert.deepEqual([(await ctx.cell('A')).Comment, (await ctx.cell('B')).Comment], [expected, 'новый']);
    ctx.section.destroy();
  }
});

test('исключить и вернуть: операция уходит из списка, видна по галочке, дубликат вернуть нельзя', async () => {
  const ctx = await setup({ transactions: [tx('A', { Date: '2026-11-09' }), tx('B'), tx('DUP', { Status: 'Archived', Description: 'Дубль' }), tx('OLD', { Status: 'Archived', ImportID: 'X' })], imports: [['IMP', 'Completed'], ['X', 'Cancelled']] });
  assert.equal(ctx.rows().length, 2);
  ctx.rows()[0].click();
  await ctx.press('Исключить из учёта');
  await ctx.press('Исключить', ctx.dialogs().at(-1).find((n) => hasClass(n, 'dlg-foot')));
  assert.equal(ctx.dialogs().length, 0);
  assert.equal((await ctx.cell('A')).Status, 'Archived');
  assert.equal(ctx.rows().length, 1);
  const toggle = ctx.input('Показать исключённые', ctx.root);
  toggle.checked = true;
  fire(toggle, 'change');
  assert.equal(ctx.rows().length, 3, 'операция отменённого импорта не показана');
  ctx.rows().find((row) => textOf(row).includes('Дубль')).click();
  assert.match(textOf(ctx.dialogs()[0]), /исключена как дубликат/);
  assert.equal(all(ctx.dialogs()[0], (n) => n.textContent === 'Вернуть в учёт').length, 0);
  ctx.dialogs()[0].find((n) => n.attrs['aria-label'] === 'Закрыть').click();
  ctx.rows()[0].click();
  await ctx.press('Вернуть в учёт');
  assert.equal((await ctx.cell('A')).Status, 'Confirmed');
  ctx.section.destroy();
});

test('сбой записи: окно остаётся, поля выключены, «Повторить» доводит то же действие без двойных событий', async () => {
  let fail = true;
  const ctx = await setup({ transactions: [tx('A')], intercept: (url) => (fail && url.includes('/values:batchUpdate') ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  ctx.rows()[0].click();
  ctx.input('Комментарий').value = 'x';
  await ctx.press('Сохранить');
  assert.match(textOf(ctx.dialogs()[0]), /Не удалось подтвердить запись/);
  assert.equal(all(ctx.dialogs()[0], (n) => hasClass(n, 'dlg-body'))[0].inert, true);
  fail = false;
  await ctx.press('Повторить');
  assert.equal(ctx.dialogs().length, 0);
  assert.equal((await ctx.cell('A')).Comment, 'x');
  assert.equal((await ctx.events()).length, 1);
  ctx.section.destroy();
});

test('незавершённый импорт: карточка только для чтения с объяснением', async () => {
  const ctx = await setup({ transactions: [tx('A')], imports: [['IMP', 'Processing']] });
  ctx.rows()[0].click();
  assert.match(textOf(ctx.dialogs()[0]), /Импорт этой выписки не завершён/);
  assert.equal(all(ctx.dialogs()[0], (n) => n.textContent === 'Сохранить').length, 0);
  ctx.section.destroy();
});

test('категории и история не загрузились: список виден, править нельзя, есть «Повторить»', async () => {
  const ctx = await setup({ transactions: [tx('A')], intercept: (url) => (decodeURIComponent(url).includes('ChangeLog') ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  assert.equal(ctx.rows().length, 1);
  assert.match(textOf(all(ctx.root, (n) => hasClass(n, 'operations-warning'))[0]), /нельзя менять/);
  assert.equal(ctx.rows()[0].find((n) => n.tagName === 'input'), null);
  ctx.rows()[0].click();
  assert.equal(ctx.dialogs().length, 0);
  ctx.section.destroy();
});

test('первые 50 и «Показать ещё»; фильтр снимает выбор', async () => {
  const ctx = await setup({ transactions: Array.from({ length: 60 }, (_, i) => tx(`T${i}`)) });
  assert.equal(ctx.rows().length, 50);
  fire(checks(ctx)[0], 'click', {});
  await ctx.press('осталось 10', ctx.root);
  assert.equal(ctx.rows().length, 60);
  const search = ctx.root.find((n) => n.type === 'search');
  search.value = 'нет такого';
  fire(search, 'input');
  assert.match(textOf(all(ctx.root, (n) => hasClass(n, 'operations-state'))[0]), /Ничего не найдено/);
  assert.equal(all(ctx.root, (n) => hasClass(n, 'selbar'))[0].hidden, true);
  ctx.section.destroy();
});

test('новые модули не содержат запрещённых API', async () => {
  for (const name of ['dialogs', 'operation-editor', 'operations-model']) {
    const source = await readFile(new URL(`../ui/${name}.js`, import.meta.url), 'utf8');
    for (const pattern of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\bconsole\b/, /localStorage/, /sessionStorage/, /\bfetch\b/, /token/i]) assert.doesNotMatch(source, pattern, name);
  }
});
