// QUEUE-17 (W48–W52): смена типа, связь двух сторон перевода, покупка для возврата — через настоящий
// createSheetsApi и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { editTransactions, pairTransferId } from '../js/transaction-edit.js';
import { EDIT_REASON, REVIEWED, appliedEvents } from '../js/change-history.js';
import { cancelImport, loadRecentImports } from '../js/import-cancel.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:05:00.000Z';
const row = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => row('Transactions', {
  TransactionID: id, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'ACC-1', Description: 'Перевод', NormalizedDescription: 'перевод',
  Amount: 1000, Currency: 'KZT', Direction: 'Debit', Type: 'Transfer', Fingerprint: `fp-${id}`, ImportID: 'IMP-A', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...overrides,
});
const credit = (id, overrides = {}) => tx(id, { AccountID: 'ACC-2', Direction: 'Credit', Type: 'Income', ImportID: 'IMP-B', Date: '2026-11-04', ...overrides });

function setup(transactions, { intercept = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  for (const id of ['IMP-A', 'IMP-B']) grids.ImportLog.push(row('ImportLog', { ImportID: id, Bank: 'Kaspi', AccountID: id, Filename: 'a.pdf', FileHash: id, ImportDate: T0, ImportStatus: 'Completed' }));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url), init, () => server.fetchImpl(url, init)) ?? server.fetchImpl(url, init);
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl, sleep: async () => {} });
  const values = async (sheet) => (await sheetsApi.readSheet(sheet)).rows.map((item) => item.values);
  return { server, sheetsApi, values, get: async (id) => (await values('Transactions')).find((item) => item.TransactionID === id) };
}
const item = (transactionId, changes, expectedUpdatedAt = T0) => ({ transactionId, expectedUpdatedAt, changes });
const run = (ctx, items, options = {}) => editTransactions({ sheetsApi: ctx.sheetsApi, items, operationId: 'op-1', now: new Date(T1), locks: null, ...options });
const ID = pairTransferId('A', 'B');
const LINK = [item('A', { TransferID: ID }), item('B', { TransferID: ID, Type: 'Transfer' })];
const link = (ctx, options) => run(ctx, LINK, { reason: EDIT_REASON.LINK, ...options });

test('W48: тип меняется вместе с категорией; сумма, направление и Fingerprint прежние', async () => {
  const ctx = setup([tx('A'), tx('E', { Type: 'Expense', CategoryID: 'food' })]);
  await run(ctx, [item('A', { Type: 'Expense', CategoryID: 'cafe' }), item('E', { Type: 'Transfer', CategoryID: '', RelationshipStatus: REVIEWED })]);
  const [a, e] = [await ctx.get('A'), await ctx.get('E')];
  assert.deepEqual([a.Type, a.CategoryID, a.Amount, a.Direction, a.Fingerprint], ['Expense', 'cafe', 1000, 'Debit', 'fp-A']);
  assert.deepEqual([e.Type, e.CategoryID, e.RelationshipStatus], ['Transfer', null, REVIEWED]);
  assert.deepEqual(appliedEvents(e, await ctx.values('ChangeLog')).map((x) => x.Field).sort(), ['CategoryID', 'RelationshipStatus', 'Type']);
});

test('W48: неподходящий тип, категория у перевода и чужой тип не записываются', async () => {
  const cases = [
    [tx('A'), { Type: 'Income' }], [tx('A'), { Type: 'Refund' }], [tx('A'), { Type: 'Investment' }], [tx('A', { Type: 'Investment' }), { Type: 'Expense' }],
    [credit('A'), { Type: 'Expense' }], [tx('A', { Type: 'Expense', CategoryID: 'food' }), { Type: 'Transfer' }], [tx('A'), { RelationshipStatus: '=1' }],
  ];
  for (const [transaction, changes] of cases) {
    const ctx = setup([transaction]);
    await assert.rejects(run(ctx, [item('A', changes)]), { code: 'INVALID_INPUT' });
    assert.equal(ctx.server.writes().length, 0);
  }
});

test('W49: связь — обе операции и Transfers одним запросом; доход становится переводом', async () => {
  const ctx = setup([tx('A'), credit('B'), tx('C')]);
  await link(ctx);
  assert.deepEqual((await ctx.values('Transactions')).map((t) => [t.Type, t.TransferID]), [['Transfer', ID], ['Transfer', ID], ['Transfer', null]]);
  const transfers = await ctx.values('Transfers');
  assert.equal(transfers.length, 1);
  assert.deepEqual([transfers[0].FromTransactionID, transfers[0].ToTransactionID, transfers[0].Amount, transfers[0].Status, transfers[0].ConfirmedAt], ['A', 'B', 1000, 'Confirmed', T1]);
  const batches = ctx.server.writes().filter((entry) => entry.url.includes('/values:batchUpdate'));
  assert.equal(batches.length, 1);
  assert.match(batches[0].body, /Transfers/);
});

test('W49: связать нельзя: другая сумма, тот же счёт, разрыв больше 3 дней, чужой ключ, одна сторона, уже связана', async () => {
  const cases = [
    [credit('B', { Amount: 1001 })], [credit('B', { AccountID: 'ACC-1' })], [credit('B', { Date: '2026-11-06' })], [credit('B', { Currency: 'USD' })],
    [credit('B'), [item('A', { TransferID: 'T' }), item('B', { TransferID: 'T', Type: 'Transfer' })]],
    [credit('B'), [LINK[0]]], [credit('B'), [LINK[0], item('B', { TransferID: ID })]], [credit('B', { Type: 'Transfer', TransferID: 'old' })],
  ];
  for (const [other, items = LINK] of cases) {
    const ctx = setup([tx('A'), other]);
    await assert.rejects(run(ctx, items), (error) => ['PAIR_CONFLICT', 'INVALID_INPUT'].includes(error.code));
    assert.equal(ctx.server.writes().length, 0);
  }
});

test('W49: снятие связи — у обеих сторон, строка Transfers остаётся; повторная связь берёт ту же строку', async () => {
  const ctx = setup([tx('A'), credit('B')]);
  await link(ctx);
  await assert.rejects(run(ctx, [item('A', { TransferID: '' }, T1)], { operationId: 'x' }), { code: 'TRANSFER_LINKED' });
  await assert.rejects(run(ctx, [item('A', { Type: 'Expense' }, T1)], { operationId: 'x' }), { code: 'TRANSFER_LINKED' });
  await assert.rejects(run(ctx, [item('A', { Status: 'Archived' }, T1)], { operationId: 'x' }), { code: 'TRANSFER_LINKED' });
  await run(ctx, [item('A', { TransferID: '' }, T1), item('B', { TransferID: '', Type: 'Income' }, T1)], { operationId: 'op-2', now: new Date(T2), reason: EDIT_REASON.UNLINK });
  assert.deepEqual((await ctx.values('Transactions')).map((t) => [t.Type, t.TransferID]), [['Transfer', null], ['Income', null]]);
  assert.deepEqual((await ctx.values('Transfers')).map((t) => t.Status), ['Cancelled']);
  await run(ctx, [item('A', { TransferID: ID }, T2), item('B', { TransferID: ID, Type: 'Transfer' }, T2)], { operationId: 'op-3', now: new Date('2026-12-14T10:06:00.000Z') });
  assert.deepEqual((await ctx.values('Transfers')).map((t) => t.Status), ['Confirmed']);
});

test('W52: обрыв на каждом запросе записи — половины связи нет, повтор доводит без двойных строк', async () => {
  for (let broken = 1; broken <= 3; broken += 1) {
    for (const lost of [false, true]) { // lost: запись прошла, но ответ и проверка потеряны
      let writes = 0;
      let down = false;
      const dead = () => Promise.resolve({ ok: false, status: 403, json: async () => ({}) });
      const ctx = setup([tx('A'), credit('B')], { intercept: (url, init, next) => {
        if (down) return dead();
        if ((init?.method ?? 'GET') === 'GET') return null;
        writes += 1;
        if (writes !== broken) return null;
        down = true;
        return lost ? next().then(() => { throw new TypeError('network'); }) : dead();
      } });
      await assert.rejects(link(ctx), { code: 'FAILED', retryable: true });
      down = false;
      writes = 99;
      const halves = (await ctx.values('Transactions')).filter((t) => t.TransferID).length;
      assert.ok(halves === 0 || halves === 2, `шаг ${broken}: половина связи`);
      const status = (await ctx.values('Transfers'))[0]?.Status;
      assert.equal(status === 'Confirmed', halves === 2, `шаг ${broken}: Transfers расходится с операциями`);
      const result = await link(ctx);
      assert.equal(result.transactions.filter((t) => t.TransferID === ID).length, 2);
      assert.deepEqual((await ctx.values('Transfers')).map((t) => t.Status), ['Confirmed']);
      const ids = (await ctx.values('ChangeLog')).map((e) => e.ChangeID);
      assert.equal(new Set(ids).size, ids.length);
      assert.equal(ids.length, 4);
    }
  }
});

test('W50: возврат привязывается к расходу того же счёта не позже возврата', async () => {
  const refund = (o) => tx('R', { Direction: 'Credit', Type: 'Income', Date: '2026-11-05', ...o });
  const buy = (o) => tx('P', { Type: 'Expense', CategoryID: 'food', ...o });
  const changes = { Type: 'Refund', RelatedTransactionID: 'P' };
  const ctx = setup([refund(), buy()]);
  await run(ctx, [item('R', changes)]);
  const saved = await ctx.get('R');
  assert.deepEqual([saved.Type, saved.RelatedTransactionID], ['Refund', 'P']);
  assert.equal((await ctx.get('P')).UpdatedAt, T0, 'покупка не меняется');
  for (const bad of [buy({ AccountID: 'ACC-2' }), buy({ Date: '2026-11-06' }), buy({ Type: 'Transfer', CategoryID: '' }), buy({ Status: 'Archived' }), buy({ Currency: 'USD' })]) {
    const other = setup([refund(), bad]);
    await assert.rejects(run(other, [item('R', changes)]), { code: 'PURCHASE_CONFLICT' });
    assert.equal(other.server.writes().length, 0);
  }
  await assert.rejects(run(ctx, [item('R', { Type: 'Income' }, T1)], { operationId: 'op-2' }), { code: 'INVALID_INPUT' }, 'у дохода покупки быть не может');
});

test('отмена импорта: связанная операция её держит, после снятия связи отмена проходит; смена типа считается правкой', async () => {
  const ctx = setup([tx('A'), credit('B'), tx('C')]);
  await link(ctx);
  await run(ctx, [item('C', { Type: 'Expense' })], { operationId: 'op-c' });
  await assert.rejects(cancelImport({ sheetsApi: ctx.sheetsApi, importId: 'IMP-A', now: new Date(T2), locks: null }), { code: 'TRANSFER_LINKED' });
  await run(ctx, [item('A', { TransferID: '' }, T1), item('B', { TransferID: '' }, T1)], { operationId: 'op-2', now: new Date(T2), reason: EDIT_REASON.UNLINK });
  assert.equal((await loadRecentImports(ctx.sheetsApi)).find((entry) => entry.importId === 'IMP-A').editedCount, 1);
  assert.equal((await cancelImport({ sheetsApi: ctx.sheetsApi, importId: 'IMP-A', now: new Date(T2), locks: null })).archivedCount, 2);
});
