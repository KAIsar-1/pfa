// QUEUE-16 (W42, W45, W46): правка операций и категории через настоящий createSheetsApi и имитацию таблицы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { editTransactions, editBlock } from '../js/transaction-edit.js';
import { EDIT_REASON, appliedEvents, isManualCategory, isUserExcluded } from '../js/change-history.js';
import { createCategory, seedCategories, STARTER_CATEGORIES } from '../js/categories.js';
import { cancelImport } from '../js/import-cancel.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:05:00.000Z';
const row = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => row('Transactions', {
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'ACC-1', Description: `Покупка ${id}`, NormalizedDescription: `покупка ${id}`,
  Amount: 1000, Currency: 'KZT', Direction: 'Debit', Type: 'Expense', Fingerprint: `fp-${id}`, ImportID: 'IMP-A', Status: 'Confirmed',
  CreatedAt: T0, UpdatedAt: T0, RelationshipStatus: 'NotLinked', ...overrides,
});
const logRow = (importId, status = 'Completed') => row('ImportLog', { ImportID: importId, Bank: 'Kaspi', AccountID: 'ACC-1', Filename: 'a.pdf', FileHash: `h-${importId}`, ImportDate: T0, ImportStatus: status });

function setup({ transactions = [tx('A1'), tx('A2'), tx('A3')], importLog = [logRow('IMP-A')], intercept = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  grids.ImportLog.push(...importLog);
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url), init, () => server.fetchImpl(url, init)) ?? server.fetchImpl(url, init);
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl, sleep: async () => {} });
  const values = async (sheet) => (await sheetsApi.readSheet(sheet)).rows.map((item) => item.values);
  const get = async (id) => (await values('Transactions')).find((item) => item.TransactionID === id);
  return { server, sheetsApi, values, get };
}
const item = (transactionId, changes, extra = {}) => ({ transactionId, expectedUpdatedAt: T0, changes, ...extra });
const run = (ctx, items, options = {}) => editTransactions({ sheetsApi: ctx.sheetsApi, items, operationId: 'op-1', now: new Date(T1), locks: null, ...options });

test('W46: пакет меняет только выбранные поля и UpdatedAt, одним запросом RAW; на каждое поле — событие с общей группой', async () => {
  const ctx = setup();
  const result = await run(ctx, [item('A1', { CategoryID: 'food', Comment: '=1+1' }), item('A3', { CategoryID: 'food' }, { reason: EDIT_REASON.SIMILAR })]);
  const [a1, a2, a3] = await ctx.values('Transactions');
  assert.deepEqual([a1.CategoryID, a1.Comment, a1.UpdatedAt, a1.Amount, a1.Description], ['food', '=1+1', T1, 1000, 'Покупка A1']);
  assert.deepEqual([a2.CategoryID, a2.UpdatedAt], [null, T0]);
  assert.deepEqual([a3.CategoryID, a3.Comment, a3.UpdatedAt], ['food', null, T1]);
  const writes = ctx.server.writes().filter((entry) => entry.url.includes('/values:batchUpdate'));
  assert.equal(writes.length, 1);
  const body = JSON.parse(writes[0].body);
  assert.equal(body.valueInputOption, 'RAW');
  assert.deepEqual(body.data.map((entry) => entry.range.replace(/\D/g, '')), ['2', '2', '2', '4', '4']);
  const events = await ctx.values('ChangeLog');
  assert.deepEqual(events.map((e) => [e.TransactionID, e.Field, e.OldValue, e.NewValue, e.Reason]), [
    ['A1', 'CategoryID', null, 'food', 'USER_EDIT'], ['A1', 'Comment', null, '=1+1', 'USER_EDIT'], ['A3', 'CategoryID', null, 'food', 'USER_EDIT_SIMILAR'],
  ]);
  assert.equal(new Set(events.map((e) => e.ChangeGroupID)).size, 1);
  assert.equal(result.transactions.length, 2);
  assert.equal(result.events.length, 3);
});

test('W46: операция изменена в другом месте — CONFLICT, не записано ничего, даже у остальных', async () => {
  const ctx = setup({ transactions: [tx('A1'), tx('A2', { UpdatedAt: T2 })] });
  await assert.rejects(run(ctx, [item('A1', { CategoryID: 'food' }), item('A2', { CategoryID: 'food' })]), { code: 'CONFLICT', retryable: false });
  assert.equal(ctx.server.writes().length, 0);
});

test('W46: сбой между историей и операциями — повтор того же действия доводит его без двойных событий', async () => {
  let fail = true;
  const ctx = setup({ intercept: (url) => (fail && url.includes('/values:batchUpdate') ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null) });
  await assert.rejects(run(ctx, [item('A1', { CategoryID: 'food' })]), { code: 'FAILED', retryable: true });
  const before = await ctx.get('A1');
  const orphan = await ctx.values('ChangeLog');
  assert.equal(before.CategoryID, null);
  assert.equal(orphan.length, 1);
  assert.deepEqual(appliedEvents(before, orphan), [], 'неприменённое событие в истории не видно');
  fail = false;
  const result = await run(ctx, [item('A1', { CategoryID: 'food' })]);
  assert.equal((await ctx.get('A1')).CategoryID, 'food');
  assert.equal((await ctx.values('ChangeLog')).length, 1);
  assert.equal(result.events.length, 1);
});

test('W46: ответ на запись потерян, но запись прошла — действие успешно; повтор ничего не пишет', async () => {
  const ctx = setup({ intercept: (url, init, next) => (url.includes('/values:batchUpdate') ? next().then(() => { throw new TypeError('network'); }) : null) });
  await run(ctx, [item('A1', { Comment: 'x' })]);
  assert.equal((await ctx.get('A1')).Comment, 'x');
  const writes = ctx.server.writes().length;
  await run(ctx, [item('A1', { Comment: 'x' })]);
  assert.equal(ctx.server.writes().length, writes);
});

test('W46: замок занят другой вкладкой — запись не начинается', async () => {
  const ctx = setup();
  const locks = { request: async (name, options, fn) => fn(null) };
  await assert.rejects(run(ctx, [item('A1', { Comment: 'x' })], { locks }), { code: 'IN_PROGRESS', retryable: true });
  assert.equal(ctx.server.writes().length, 0);
});

test('W45: закрыты операции незавершённого и отменённого импорта, дубликаты, переводы; незнакомые поля не меняются', async () => {
  const cases = [
    [{ importLog: [logRow('IMP-A', 'Processing')] }, { Comment: 'x' }, 'IMPORT_NOT_FINISHED'],
    [{ importLog: [logRow('IMP-A', 'Cancelled')], transactions: [tx('A1', { Status: 'Archived' })] }, { Status: 'Confirmed' }, 'IMPORT_CANCELLED'],
    [{ transactions: [tx('A1', { Status: 'Archived' })] }, { Status: 'Confirmed' }, 'NOT_USER_EXCLUDED'],
    [{ transactions: [tx('A1', { TransferID: 'T' })] }, { Status: 'Archived' }, 'TRANSFER_LINKED'],
    [{ transactions: [tx('A1', { Type: 'Transfer' })] }, { CategoryID: 'food' }, 'INVALID_INPUT'],
    [{}, { Amount: '1' }, 'INVALID_INPUT'],
    [{}, { Status: 'Deleted' }, 'INVALID_INPUT'],
  ];
  for (const [options, changes, code] of cases) {
    const ctx = setup(options);
    await assert.rejects(run(ctx, [item('A1', changes)]), { code });
    assert.equal(ctx.server.writes().length, 0, code);
  }
});

test('W45: исключить -> вернуть -> отменить возврат; после решения «Дубликат» вернуть нельзя', async () => {
  const ctx = setup();
  await run(ctx, [item('A1', { Status: 'Archived' })], { reason: EDIT_REASON.EXCLUDE });
  assert.equal(isUserExcluded(await ctx.get('A1'), await ctx.values('ChangeLog')), true);
  await run(ctx, [item('A1', { Status: 'Confirmed' }, { expectedUpdatedAt: T1 })], { reason: EDIT_REASON.RESTORE, operationId: 'op-2', now: new Date(T2) });
  assert.equal((await ctx.get('A1')).Status, 'Confirmed');
  await run(ctx, [item('A1', { Status: 'Archived' }, { expectedUpdatedAt: T2 })], { reason: EDIT_REASON.UNDO, operationId: 'op-3', now: new Date('2026-12-14T10:06:00.000Z') });
  const values = await ctx.get('A1');
  const events = await ctx.values('ChangeLog');
  assert.equal(isUserExcluded(values, events), true);
  const asDuplicate = [...events, { TransactionID: 'A1', Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', Reason: 'USER_MARKED_DUPLICATE of A2' }];
  assert.equal(isUserExcluded(values, asDuplicate), false);
  assert.equal(editBlock(values, { imports: [], events: asDuplicate }).code, 'NOT_USER_EXCLUDED');
});

test('отмена импорта после ручных правок проходит и ничего не теряет из истории', async () => {
  const ctx = setup();
  await run(ctx, [item('A1', { CategoryID: 'food', Comment: 'x' })]);
  await run(ctx, [item('A2', { Status: 'Archived' })], { reason: EDIT_REASON.EXCLUDE, operationId: 'op-2' });
  const result = await cancelImport({ sheetsApi: ctx.sheetsApi, importId: 'IMP-A', now: new Date(T2), locks: null });
  assert.equal(result.archivedCount, 2);
  assert.ok((await ctx.values('Transactions')).every((item_) => item_.Status === 'Archived'));
  assert.equal((await ctx.get('A1')).CategoryID, 'food');
  await assert.rejects(run(ctx, [item('A2', { Status: 'Confirmed' }, { expectedUpdatedAt: T1 })], { reason: EDIT_REASON.RESTORE, operationId: 'op-3' }), { code: 'IMPORT_CANCELLED' });
});

test('«проставлена вручную»: правка — да, вместе с похожими — нет, отмена возвращает прежний ответ', () => {
  const e = (OldValue, NewValue, Reason) => ({ TransactionID: 'A1', Field: 'CategoryID', OldValue, NewValue, Reason });
  const v = (CategoryID) => ({ TransactionID: 'A1', CategoryID });
  const manual = e('', 'a', EDIT_REASON.MANUAL);
  const similar = e('a', 'b', EDIT_REASON.SIMILAR);
  assert.equal(isManualCategory(v(null), []), false);
  assert.equal(isManualCategory(v('z'), []), true, 'вписана в таблицу руками');
  assert.equal(isManualCategory(v('a'), [manual]), true);
  assert.equal(isManualCategory(v('b'), [manual, similar]), false);
  assert.equal(isManualCategory(v('a'), [manual, similar, e('b', 'a', EDIT_REASON.UNDO)]), true);
  assert.equal(isManualCategory(v('b'), [e('', 'b', EDIT_REASON.SIMILAR), e('b', 'c', EDIT_REASON.MANUAL), e('c', 'b', EDIT_REASON.UNDO)]), false);
});

test('W42: стартовый список пишется один раз и только в пустой лист; своя категория не двоится', async () => {
  const ctx = setup();
  assert.equal((await seedCategories(ctx.sheetsApi)).length, STARTER_CATEGORIES.length);
  const writes = ctx.server.writes().length;
  const again = await seedCategories(ctx.sheetsApi);
  assert.equal(ctx.server.writes().length, writes);
  assert.ok(again.every((c) => c.IsActive === true));
  const first = await createCategory(ctx.sheetsApi, { name: '  Подарки ', type: 'Expense' });
  const second = await createCategory(ctx.sheetsApi, { name: 'подарки', type: 'Expense' });
  assert.equal(first.category.Name, 'Подарки');
  assert.equal(second.category.CategoryID, first.category.CategoryID);
  assert.equal(second.categories.length, STARTER_CATEGORIES.length + 1);
  await assert.rejects(createCategory(ctx.sheetsApi, { name: 'Зарплата', type: 'Expense' }), { code: 'OTHER_TYPE' });
  await assert.rejects(createCategory(ctx.sheetsApi, { name: ' ', type: 'Expense' }), { code: 'INVALID_INPUT' });
});
