// QUEUE-20 (W64, W65): столбец AccountID и запись лимитов. Имитация Google Sheets, без сети и реальных данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS, validateSheetHeaders } from '../js/sheets-api.js';
import { invertChanges, saveBudgets, toBudget } from '../js/budgets.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const OLD = ['BudgetID', 'Month', 'CategoryID', 'Limit', 'Currency'];
const FOOD = { month: '2026-12', categoryId: 'food', accountId: '', limit: 8_000_000, currency: 'KZT' };
const CARD = { month: '2026-12', categoryId: 'food', accountId: 'KZ00DEMO0000004417', limit: 5_000_000, currency: 'KZT' };

function setup({ budgets = [], old = false } = {}) {
  const grids = readyGrids();
  if (old) grids.Budgets = [[...OLD]];
  grids.Budgets.push(...budgets);
  grids.Categories.push(['food', 'Продукты', '', 'Expense', true], ['cafe', 'Кафе', '', 'Expense', true], ['salary', 'Зарплата', '', 'Income', true]);
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: () => 'tok', fetchImpl: server.fetchImpl, sleep: async () => {} });
  const grid = (name) => server.state.sheets.find((sheet) => sheet.title === name).grid;
  const save = (changes, operationId = 'op', more = {}) => saveBudgets({ sheetsApi, changes, operationId, now: '2026-12-14T10:00:00.000Z', locks: null, ...more });
  const filled = () => grid('Budgets').slice(1).filter((row) => row.some((value) => value !== ''));
  return { server, sheetsApi, grid, save, filled };
}

test('лист Budgets без AccountID остаётся годным; чужой заголовок на этом месте — нет', async () => {
  assert.equal(validateSheetHeaders('Budgets', OLD).ok, true);
  assert.equal(validateSheetHeaders('Budgets', [...SHEET_SCHEMAS.Budgets]).ok, true);
  assert.equal(validateSheetHeaders('Budgets', [...OLD, 'Заметка']).ok, false);
  assert.equal(validateSheetHeaders('Budgets', OLD.slice(0, 4)).ok, false);
  assert.equal(validateSheetHeaders('Categories', ['CategoryID', 'Name', 'ParentCategoryID', 'Type']).ok, false, 'у других листов все столбцы обязательны');
  const ctx = setup({ old: true, budgets: [['b1', '2026-12', 'food', 8000000, 'KZT']] });
  assert.equal((await ctx.sheetsApi.inspectSpreadsheet()).status, 'READY');
  const { rows } = await ctx.sheetsApi.readSheet('Budgets');
  assert.deepEqual(toBudget(rows[0].values), { id: 'b1', ...FOOD });
  assert.equal(ctx.server.writes().length, 0, 'открытие таблицы ничего не пишет');
});

test('общий лимит записывается в прежнюю таблицу без нового столбца, лимит по счёту его добавляет', async () => {
  const ctx = setup({ old: true });
  const first = await ctx.save([{ expected: null, next: FOOD }], 'op1');
  assert.deepEqual(ctx.grid('Budgets')[0], OLD);
  assert.deepEqual(first.budgets.map(toBudget), [{ id: first.changes[0].id, ...FOOD }]);
  await ctx.save([{ expected: null, next: CARD }], 'op2');
  assert.deepEqual(ctx.grid('Budgets')[0], [...SHEET_SCHEMAS.Budgets]);
  assert.equal(ctx.grid('Budgets')[2][5], CARD.accountId);
  const events = ctx.grid('ChangeLog').slice(1);
  assert.deepEqual(events.map((row) => [row[2], row[5], row[6], row[8]]), [['Budget', 'Budget', '', 'Create'], ['Budget', 'Budget', '', 'Create']]);
  assert.equal(events[0][7], '2026-12 | food | все счета | 8000000 | KZT');
});

test('занятый столбец F не перезаписывается', async () => {
  const ctx = setup({ old: true, budgets: [['b1', '2026-12', 'cafe', 100, 'KZT', 'моя заметка']] });
  await assert.rejects(ctx.save([{ expected: null, next: CARD }]), { code: 'CONFLICT', message: /столбец F занят/ });
  assert.deepEqual(ctx.grid('Budgets')[0], OLD);
  assert.equal(ctx.filled().length, 1);
});

test('изменение, удаление и их отмена', async () => {
  const ctx = setup({ budgets: [['b1', '2026-12', 'food', 8000000, 'KZT'], ['b2', '2026-12', 'cafe', 2000000, 'KZT', '']] });
  const edited = await ctx.save([{ id: 'b1', expected: FOOD, next: { ...CARD, month: '2026-11' } }], 'op1');
  assert.deepEqual(ctx.filled()[0], ['b1', '2026-11', 'food', 5000000, 'KZT', CARD.accountId]);
  await ctx.save(invertChanges(edited.changes), 'op2');
  assert.deepEqual(toBudget(Object.fromEntries(SHEET_SCHEMAS.Budgets.map((key, index) => [key, ctx.filled()[0][index]]))), { id: 'b1', ...FOOD });
  const removed = await ctx.save([{ id: 'b1', expected: FOOD, next: null }], 'op3');
  assert.deepEqual(removed.budgets.map((row) => row.BudgetID), ['b2']);
  const back = await ctx.save(invertChanges(removed.changes), 'op4');
  assert.deepEqual(back.budgets.map(toBudget).find((row) => row.id === 'b1'), { id: 'b1', ...FOOD });
  assert.deepEqual(ctx.grid('ChangeLog').slice(1).map((row) => row[8]), ['Update', 'Update', 'Delete', 'Create']);
});

test('копия плана пишется одной пачкой и отменяется целиком', async () => {
  const ctx = setup({ budgets: [['b1', '2026-11', 'food', 8000000, 'KZT', '']] });
  const copy = await ctx.save([{ expected: null, next: FOOD }, { expected: null, next: { ...FOOD, categoryId: 'cafe' } }], 'op1');
  assert.equal(copy.budgets.length, 3);
  assert.equal(new Set(copy.budgets.map((row) => row.BudgetID)).size, 3);
  assert.equal((await ctx.save(invertChanges(copy.changes), 'op2')).budgets.length, 1);
});

test('второй такой же лимит не создаётся, в том числе в одной пачке', async () => {
  const ctx = setup({ budgets: [['b1', '2026-12', 'food', 8000000, 'KZT', ''], ['b2', '2026-12', 'cafe', 100, 'KZT', '']] });
  await assert.rejects(ctx.save([{ expected: null, next: FOOD }]), { code: 'EXISTS' });
  await assert.rejects(ctx.save([{ id: 'b2', expected: { ...FOOD, categoryId: 'cafe', limit: 100 }, next: FOOD }]), { code: 'EXISTS' });
  await assert.rejects(ctx.save([{ expected: null, next: { ...FOOD, month: '2027-01' } }, { expected: null, next: { ...FOOD, month: '2027-01' } }]), { code: 'EXISTS' });
  assert.equal(ctx.server.writes().length, 0);
});

test('лимит переехал на другой месяц, на прежнем месте можно создать новый', async () => {
  const ctx = setup();
  const first = await ctx.save([{ expected: null, next: FOOD }], 'op1');
  await ctx.save([{ id: first.changes[0].id, expected: FOOD, next: { ...FOOD, month: '2026-11' } }], 'op2');
  const second = await ctx.save([{ expected: null, next: FOOD }], 'op3');
  assert.equal(second.budgets.length, 2);
  assert.notEqual(second.changes[0].id, first.changes[0].id);
});

test('чужая правка не перезаписывается', async () => {
  const ctx = setup({ budgets: [['b1', '2026-12', 'food', 9000000, 'KZT', '']] });
  for (const next of [{ ...FOOD, limit: 1 }, null]) await assert.rejects(ctx.save([{ id: 'b1', expected: FOOD, next }]), { code: 'CONFLICT' });
  await assert.rejects(ctx.save([{ id: 'нет', expected: FOOD, next: { ...FOOD, limit: 1 } }]), { code: 'CONFLICT' });
  assert.equal(ctx.server.writes().length, 0);
});

test('повтор после сбоя на любом шаге доводит запись до конца без дублей', async () => {
  for (const [kind, skip] of [['append', 0], ['append', 1], ['headers', 0], ['headers', 1]]) {
    const ctx = setup({ old: true, budgets: [['b1', '2026-12', 'cafe', 100, 'KZT']] });
    const changes = [{ id: 'b1', expected: { ...FOOD, categoryId: 'cafe', limit: 100 }, next: { ...FOOD, categoryId: 'cafe', limit: 200 } }, { expected: null, next: CARD }];
    ctx.server.fail(kind, { status: 403, times: 1, skip });
    await assert.rejects(ctx.save(changes), { retryable: true }, `${kind} ${skip}`);
    const result = await ctx.save(changes);
    assert.deepEqual(result.budgets.map(toBudget).map((row) => [row.categoryId, row.accountId, row.limit]), [['cafe', '', 200], ['food', CARD.accountId, CARD.limit]], `${kind} ${skip}`);
    assert.equal(ctx.grid('ChangeLog').length, 3);
    assert.deepEqual((await ctx.save(changes)).budgets, result.budgets, 'ещё один повтор ничего не меняет');
    assert.equal(ctx.grid('ChangeLog').length, 3);
  }
});

test('неверные данные отклоняются до запросов', async () => {
  const ctx = setup();
  const bad = [{ ...FOOD, limit: 0 }, { ...FOOD, limit: 1.5 }, { ...FOOD, month: '2026-13' }, { ...FOOD, categoryId: '' }, { ...FOOD, currency: 'USD' }, { ...FOOD, accountId: null }];
  for (const next of bad) await assert.rejects(ctx.save([{ expected: null, next }]), { code: 'INVALID_INPUT' });
  await assert.rejects(ctx.save([]), { code: 'INVALID_INPUT' });
  assert.equal(ctx.server.log.length, 0);
  await assert.rejects(ctx.save([{ expected: null, next: { ...FOOD, categoryId: 'salary' } }]), { code: 'CONFLICT' });
  assert.equal(ctx.server.writes().length, 0);
});
