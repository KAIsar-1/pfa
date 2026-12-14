// QUEUE-17 (W47–W51): экран «Требуют проверки» и смена типа в карточке — через настоящую связку
// createSheetsLink и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { mountReviewSection } from '../ui/review-section.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => rowOf('Transactions', {
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'KZ00TEST4417', Description: 'Иван И.', NormalizedDescription: 'иван и.', Amount: 1000, Currency: 'KZT',
  Direction: 'Debit', Type: 'Transfer', Fingerprint: 'f', ImportID: 'IMP', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...overrides,
});
const income = (id, o = {}) => tx(id, { AccountID: 'KZ00TEST9001', Direction: 'Credit', Type: 'Income', Description: 'Пополнение', NormalizedDescription: 'пополнение', Date: '2026-11-03', ...o });
const buy = (id, o = {}) => tx(id, { Type: 'Expense', CategoryID: 'food', Description: 'Магазин', NormalizedDescription: 'магазин', ...o });
const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type, event) => { for (const fn of node.listeners[type] ?? []) fn(event); };

async function setup(transactions, { screen = 'review', intercept = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  grids.Categories.push(...STARTER_CATEGORIES.map((row) => rowOf('Categories', row)));
  grids.ImportLog.push(rowOf('ImportLog', { ImportID: 'IMP', ImportStatus: 'Completed', Filename: 'a.pdf' }));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url), init) ?? server.fetchImpl(url, init);
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl, sleep: async () => {} });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl, createApi: () => api });
  const root = new FakeEl('div');
  const counts = [];
  const common = { root, documentRef: fakeDocument(), windowRef: null, editor: link.editor };
  const section = screen === 'review'
    ? mountReviewSection({ ...common, loadReview: link.loadReview, resolveDuplicate: link.resolveDuplicate, onCount: (n) => counts.push(n) })
    : mountOperationsSection({ ...common, loadTransactions: link.loadTransactions });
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
    root, section, server, counts, dialogs, button,
    press: async (text, node) => { button(text, node).click(); await saved(); },
    cards: () => all(root, (n) => hasClass(n, 'review-card')),
    toast: () => all(root, (n) => hasClass(n, 'toast'))[0] ?? null,
    select: (label, value) => {
      const node = all(dialogs().at(-1) ?? root, (n) => n.tagName === 'label' && textOf(n).startsWith(label))[0].find((n) => n.tagName === 'select');
      node.value = value;
      fire(node, 'change');
    },
    rows: () => all(root, (n) => hasClass(n, 'operation-item')),
    cell: async (id) => (await api.readSheet('Transactions')).rows.find(({ values }) => values.TransactionID === id).values,
    sheet: async (name) => (await api.readSheet(name)).rows.map(({ values }) => values),
  };
}

test('«Это расход» с категорией — один ответ на все отмеченные; снятая операция остаётся вопросом; «Отменить» возвращает всё', async () => {
  const ctx = await setup([tx('A'), tx('B', { Date: '2026-11-03' }), tx('C', { Date: '2026-11-04' })]);
  assert.deepEqual(ctx.counts, [1]);
  const [card] = ctx.cards();
  assert.match(textOf(card), /Иван И\..*3 операции/);
  const box = all(card, (n) => n.type === 'checkbox')[0]; // новая сверху: C
  box.checked = false;
  fire(box, 'change');
  await ctx.press('Выберите категорию', card);
  await ctx.press('Кафе');
  await ctx.press('Это расход: 2', card);
  for (const id of ['A', 'B']) { const t = await ctx.cell(id); assert.deepEqual([t.Type, t.CategoryID], ['Expense', 'cafe']); }
  assert.equal((await ctx.cell('C')).Type, 'Transfer');
  assert.equal(ctx.cards().length, 1);
  assert.match(textOf(ctx.toast()), /Записано в расходы: 2 операции/);
  assert.ok((await ctx.sheet('ChangeLog')).every((event) => event.Reason === 'USER_REVIEWED'));
  await ctx.press('Отменить', ctx.toast());
  const back = await ctx.cell('A');
  assert.deepEqual([back.Type, back.CategoryID], ['Transfer', null]);
  assert.match(textOf(ctx.cards()[0]), /3 операции/);
  ctx.section.destroy();
});

test('«Между своими счетами» закрывает вопрос и остаётся переводом; всё проверено — значка нет', async () => {
  const ctx = await setup([tx('A')]);
  await ctx.press('Между своими счетами', ctx.cards()[0]);
  const t = await ctx.cell('A');
  assert.deepEqual([t.Type, t.RelationshipStatus], ['Transfer', 'Reviewed']);
  assert.equal(ctx.cards().length, 0);
  assert.equal(ctx.counts.at(-1), 0);
  assert.match(textOf(ctx.root), /Всё проверено/);
  await ctx.section.reload();
  await settle();
  assert.equal(ctx.counts.at(-1), 0, 'после перезагрузки вопрос не возвращается');
  ctx.section.destroy();
});

test('пара: обе стороны видны, «Связать» связывает, «Отменить» снимает связь и возвращает доход', async () => {
  const ctx = await setup([tx('A'), income('B', { CategoryID: 'salary' })]);
  const [card] = ctx.cards();
  assert.match(textOf(card), /Списание.*Иван И\..*Зачисление.*Пополнение.*записано как доход/);
  await ctx.press('Связать', card);
  const [a, b] = [await ctx.cell('A'), await ctx.cell('B')];
  assert.ok(a.TransferID);
  assert.deepEqual([b.TransferID, b.Type, b.CategoryID], [a.TransferID, 'Transfer', null]);
  assert.equal((await ctx.sheet('Transfers'))[0].Status, 'Confirmed');
  await ctx.press('Отменить', ctx.toast());
  const again = await ctx.cell('B');
  assert.deepEqual([again.TransferID, again.Type, again.CategoryID], [null, 'Income', 'salary']);
  assert.equal((await ctx.sheet('Transfers'))[0].Status, 'Cancelled');
  assert.equal(ctx.cards().length, 1);
  ctx.section.destroy();
});

test('пара: вторую сторону можно выбрать; «Перевод без пары» больше не предлагает ту же пару', async () => {
  const ctx = await setup([tx('A'), income('B'), income('C', { Date: '2026-11-05', Description: 'Другое' })]);
  ctx.select('Подходящих операций: 2', 'C');
  await ctx.press('Связать', ctx.cards()[0]);
  assert.equal((await ctx.cell('B')).TransferID, null);
  assert.ok((await ctx.cell('C')).TransferID);
  ctx.section.destroy();

  const other = await setup([tx('A'), income('B')]);
  await other.press('Перевод без пары', other.cards()[0]);
  assert.equal(other.cards().length, 0);
  other.section.destroy();
});

test('возврат: покупка выбирается из списка; «Покупки нет в списке» закрывает вопрос', async () => {
  const refund = tx('R', { Direction: 'Credit', Type: 'Refund', Date: '2026-11-09', Amount: 5000, Description: 'Магазин', NormalizedDescription: 'магазин' });
  const ctx = await setup([refund, buy('P')]);
  await ctx.press('Выбрать покупку', ctx.cards()[0]);
  assert.match(textOf(ctx.dialogs()[0]), /Магазин.*Меньше возврата/);
  await ctx.press('Магазин');
  assert.equal((await ctx.cell('R')).RelatedTransactionID, 'P');
  assert.equal(ctx.counts.at(-1), 0);
  ctx.section.destroy();

  const none = await setup([refund]);
  await none.press('Выбрать покупку', none.cards()[0]);
  await none.press('Покупки нет в списке');
  assert.equal((await none.cell('R')).RelationshipStatus, 'Reviewed');
  assert.equal(none.counts.at(-1), 0);
  none.section.destroy();
});

test('вкладки считают карточки; без категории — кнопка недоступна, пока категория не выбрана', async () => {
  const ctx = await setup([tx('A'), buy('P', { CategoryID: '' }), buy('Q', { CategoryID: '' })]);
  assert.equal(ctx.counts.at(-1), 2);
  await ctx.press('Без категории', all(ctx.root, (n) => hasClass(n, 'tabs'))[0]);
  assert.equal(ctx.cards().length, 1);
  assert.equal(ctx.button('Сохранить: 2').disabled, true);
  await ctx.press('Выберите категорию', ctx.cards()[0]);
  await ctx.press('Продукты');
  await ctx.press('Сохранить: 2', ctx.cards()[0]);
  assert.equal((await ctx.cell('Q')).CategoryID, 'food');
  assert.match(textOf(ctx.root), /Здесь пусто/);
  ctx.section.destroy();
});

test('сбой записи: карточка на месте, «Повторить» доводит то же действие', async () => {
  let fail = true;
  const ctx = await setup([tx('A')], { intercept: (url) => (fail && url.includes('/values:batchUpdate') ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  await ctx.press('Это расход', ctx.cards()[0]);
  assert.match(textOf(ctx.toast()), /Не удалось подтвердить запись/);
  assert.equal(ctx.cards().length, 1);
  fail = false;
  await ctx.press('Повторить', ctx.toast());
  assert.equal((await ctx.cell('A')).Type, 'Expense');
  assert.equal((await ctx.sheet('ChangeLog')).length, 1);
  assert.equal(ctx.cards().length, 1, 'теперь это расход без категории');
  ctx.section.destroy();
});

test('не загрузилось: сообщение и «Повторить»; число неизвестно', async () => {
  let fail = true;
  const ctx = await setup([tx('A')], { intercept: () => (fail ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  assert.deepEqual(ctx.counts, [null]);
  fail = false;
  await ctx.press('Повторить', ctx.root);
  assert.equal(ctx.cards().length, 1);
  ctx.section.destroy();
});

test('карточка операции: доход -> возврат с покупкой; у похожих меняется тип; связь снимается', async () => {
  const ctx = await setup([income('R', { AccountID: 'KZ00TEST4417', Date: '2026-11-09' }), buy('P')], { screen: 'operations' });
  ctx.rows()[0].click();
  ctx.select('Тип', 'Refund');
  await ctx.press('Выберите покупку');
  await ctx.press('Магазин');
  await ctx.press('Сохранить');
  const r = await ctx.cell('R');
  assert.deepEqual([r.Type, r.RelatedTransactionID], ['Refund', 'P']);
  ctx.section.destroy();

  const two = await setup([tx('A', { Date: '2026-11-09' }), tx('B'), tx('L', { TransferID: 'pair-L-M' }), income('M', { TransferID: 'pair-L-M', Type: 'Transfer' })], { screen: 'operations' });
  two.rows()[0].click();
  two.select('Тип', 'Expense');
  const similar = all(two.dialogs()[0], (n) => n.tagName === 'label' && textOf(n).includes('Изменить и похожие: 1'))[0].find((n) => n.tagName === 'input');
  similar.checked = true;
  await two.press('Сохранить');
  assert.deepEqual([(await two.cell('A')).Type, (await two.cell('B')).Type, (await two.cell('L')).Type], ['Expense', 'Expense', 'Transfer']);
  two.rows().find((row) => textOf(row).includes('Пополнение')).click();
  await two.press('Снять связь');
  assert.deepEqual([(await two.cell('L')).TransferID, (await two.cell('M')).TransferID], [null, null]);
  two.section.destroy();
});

test('выбранным можно сменить тип: у переводов категория снимается, связанные пропускаются', async () => {
  const ctx = await setup([buy('P', { Date: '2026-11-09' }), tx('L', { TransferID: 'T' })], { screen: 'operations' });
  for (const row of ctx.rows()) fire(row.find((n) => n.tagName === 'input'), 'click', {});
  await ctx.press('Тип', all(ctx.root, (n) => hasClass(n, 'actbar'))[0]);
  assert.match(textOf(ctx.dialogs()[0]), /Пропустим: 1/);
  const transfer = all(ctx.dialogs()[0], (n) => n.type === 'radio')[1];
  fire(transfer, 'change');
  assert.match(textOf(ctx.dialogs()[0]), /Категория снимется у 1 операции/);
  await ctx.press('Изменить');
  const p = await ctx.cell('P');
  assert.deepEqual([p.Type, p.CategoryID, p.RelationshipStatus], ['Transfer', null, 'Reviewed']);
  ctx.section.destroy();
});

test('новые модули не содержат запрещённых API', async () => {
  for (const name of ['review-section', 'review-model']) {
    const source = await readFile(new URL(`../ui/${name}.js`, import.meta.url), 'utf8');
    for (const pattern of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\bconsole\b/, /localStorage/, /sessionStorage/, /\bfetch\b/, /token/i]) assert.doesNotMatch(source, pattern, name);
  }
});
