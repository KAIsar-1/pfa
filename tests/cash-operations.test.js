// QUEUE-18 (W54–W58): «Наличные» и карточка счёта через настоящий createSheetsApi и имитацию таблицы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { editTransactions, pairTransferId } from '../js/transaction-edit.js';
import { addSpending, createCashAccount, moveToCash } from '../js/cash-operations.js';
import { saveAccount } from '../js/accounts.js';
import { cashBalance, isDay, isWithdrawal, parseMoney } from '../js/cash-account.js';
import { DEFAULT_TYPE_MAP } from '../parsers/kaspi-gold-adapter.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:05:00.000Z';
const row = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => row('Transactions', {
  TransactionID: id, Date: '2026-12-05', Bank: 'Kaspi', AccountID: 'ACC-1', Description: 'Банкомат ТЕСТ', NormalizedDescription: 'банкомат тест',
  Amount: 500000, Currency: 'KZT', Direction: 'Debit', Type: 'Transfer', Fingerprint: `fp-${id}`, ImportID: 'IMP-A', Status: 'Confirmed',
  CreatedAt: T0, UpdatedAt: T0, RelationshipStatus: 'NotLinked', ...overrides,
});
const LEG = 'cash-in-W1';
const LINK = pairTransferId('W1', LEG);
const SPEND = 'cash-out-00000000-0000-4000-8000-000000000001';

function setup({ transactions = [tx('W1')], intercept = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  grids.ImportLog.push(row('ImportLog', { ImportID: 'IMP-A', Bank: 'Kaspi', AccountID: 'ACC-1', Filename: 'a.pdf', FileHash: 'h', ImportDate: T0, ImportStatus: 'Completed' }));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const fetchImpl = (url, init) => intercept?.(String(url), init) ?? server.fetchImpl(url, init);
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl, sleep: async () => {} });
  const values = async (sheet) => (await sheetsApi.readSheet(sheet)).rows.map((item) => item.values);
  const get = async (id) => (await values('Transactions')).find((item) => item.TransactionID === id);
  return { server, sheetsApi, values, get, balance: async () => cashBalance(await values('Transactions')).minor };
}
const base = (ctx, operationId = 'op', now = T1) => ({ sheetsApi: ctx.sheetsApi, operationId, now, locks: null });
const open = (ctx, openingMinor = 100000, date = '2026-12-01') => createCashAccount({ ...base(ctx, 'op-open', T0), openingMinor, date });
const spend = (ctx, extra = {}) => addSpending({ ...base(ctx, 'op-spend'), spendingId: SPEND, amountMinor: 30000, date: '2026-12-10', categoryId: 'food', description: 'Обед', ...extra });
const move = (ctx, extra = {}) => moveToCash({ ...base(ctx, 'op-move'), transactionId: 'W1', expectedUpdatedAt: T0, ...extra });
const denied = { ok: false, status: 403, json: async () => ({}) };

test('W54: деньги и даты разбираются строго', () => {
  assert.deepEqual(['2 500,50', '2500.5', '0', '1'].map(parseMoney), [250050, 250050, 0, 100]);
  assert.deepEqual(['', '-5', '1,234', 'abc', '1e5'].map(parseMoney), [null, null, null, null, null]);
  assert.deepEqual(['2026-12-31', '2026-02-30', '31.12.2026', ''].map(isDay), [true, false, false, false]);
});

test('W58: строка «Снятие» из выписки — перевод; снятие узнаётся по описанию', () => {
  assert.equal(DEFAULT_TYPE_MAP['Снятие'], 'Transfer');
  const w = { Direction: 'Debit', Type: 'Transfer', Currency: 'KZT', Description: 'Банкомат ТЕСТ', Bank: 'Kaspi', AccountID: 'ACC-1' };
  assert.equal(isWithdrawal(w), true);
  for (const change of [{ Direction: 'Credit' }, { Type: 'Expense' }, { Currency: 'USD' }, { TransferID: 'x' }, { Description: 'Банкоматик' }, { Description: 'Иван И.' }]) assert.equal(isWithdrawal({ ...w, ...change }), false);
});

test('W56: счёт создаётся с остатком, который не считается доходом; повтор второй строки не создаёт', async () => {
  const ctx = setup();
  const result = await open(ctx);
  await open(ctx);
  const cash = (await ctx.values('Transactions')).filter((item) => item.Bank === 'Наличные');
  assert.deepEqual(cash.map((item) => [item.TransactionID, item.Type, item.Direction, item.Amount, item.Status]), [['cash-opening', 'OpeningBalance', 'Credit', 100000, 'Confirmed']]);
  assert.deepEqual((await ctx.values('Accounts')).map((item) => [item.AccountID, item.Bank, item.Currency, item.IsActive]), [['cash', 'Наличные', 'KZT', true]]);
  assert.equal(result.accounts.length, 1);
  assert.equal((await ctx.values('ChangeLog')).length, 2);
  await assert.rejects(createCashAccount({ ...base(ctx, 'op-2'), openingMinor: 5, date: '2026-12-01' }), { code: 'CONFLICT' });
});

test('W56: ноль на начало допустим, строка всё равно есть: от её даты считается остаток', async () => {
  const ctx = setup();
  await open(ctx, 0);
  assert.equal((await ctx.get('cash-opening')).Amount, 0);
  await spend(ctx, { date: '2026-11-30' });
  assert.equal(await ctx.balance(), 0);
});

test('W56: создание счёта оборвалось после остатка — повтор дописывает только Accounts', async () => {
  let appends = 0;
  let fail = true;
  const ctx = setup({ intercept: (url, init) => (fail && String(init?.body).includes('"appendCells"') && ++appends === 3 ? Promise.resolve(denied) : null) });
  await assert.rejects(open(ctx), { code: 'FAILED', retryable: true });
  assert.equal((await ctx.values('Accounts')).length, 0);
  fail = false;
  await open(ctx);
  assert.equal((await ctx.values('Transactions')).filter((item) => item.TransactionID === 'cash-opening').length, 1);
  assert.equal((await ctx.values('Accounts')).length, 1);
  assert.equal((await ctx.values('ChangeLog')).length, 2);
});

test('W56: трата уменьшает остаток; двойное нажатие не создаёт вторую; без счёта трата не пишется', async () => {
  const ctx = setup();
  await assert.rejects(spend(ctx), { code: 'NO_CASH_ACCOUNT' });
  assert.equal(ctx.server.writes().length, 0);
  await open(ctx);
  let busy = false;
  const locks = { async request(name, options, run) { if (busy) return run(null); busy = true; try { return await run({}); } finally { busy = false; } } };
  const both = await Promise.allSettled([spend(ctx, { locks }), spend(ctx, { locks })]);
  assert.deepEqual([both[0].status, both[1].reason?.code], ['fulfilled', 'IN_PROGRESS']);
  await spend(ctx);
  const rows = (await ctx.values('Transactions')).filter((item) => item.TransactionID === SPEND);
  assert.equal(new Set(rows.map((item) => item.TransactionID)).size, 1);
  assert.deepEqual([rows[0].Type, rows[0].Direction, rows[0].CategoryID, rows[0].Description, rows[0].NormalizedDescription], ['Expense', 'Debit', 'food', 'Обед', 'обед']);
  assert.equal(rows.length, 1);
  assert.equal(await ctx.balance(), 70000);
  await assert.rejects(spend(ctx, { amountMinor: 99 }), { code: 'CONFLICT' });
});

test('W56: сбой записи траты — повтор доводит её без второго события', async () => {
  let fail = false;
  let appends = 0;
  const ctx = setup({ intercept: (url, init) => (fail && String(init?.body).includes('"appendCells"') && ++appends === 2 ? Promise.resolve(denied) : null) });
  await open(ctx);
  fail = true;
  await assert.rejects(spend(ctx), { code: 'FAILED' });
  assert.equal(await ctx.get(SPEND), undefined);
  fail = false;
  await spend(ctx);
  assert.equal((await ctx.values('ChangeLog')).filter((event) => event.EntityID === SPEND).length, 1);
});

test('W57: у внесённой траты меняются сумма, дата и описание; у строки из выписки — нет', async () => {
  const ctx = setup();
  await open(ctx);
  await spend(ctx);
  await editTransactions({ ...base(ctx, 'op-e', T2), items: [{ transactionId: SPEND, expectedUpdatedAt: T1, changes: { Amount: '45000', Date: '2026-12-11', Description: 'Ужин' } }] });
  const after = await ctx.get(SPEND);
  assert.deepEqual([after.Amount, after.Date, after.Description, after.NormalizedDescription], [45000, '2026-12-11', 'Ужин', 'ужин']);
  assert.equal(await ctx.balance(), 55000);
  const edit = (id, changes, expectedUpdatedAt) => editTransactions({ ...base(ctx, `op-${id}-${JSON.stringify(changes)}`, T2), items: [{ transactionId: id, expectedUpdatedAt, changes }] });
  await assert.rejects(edit('W1', { Amount: '1' }, T0), { code: 'INVALID_INPUT' });
  for (const changes of [{ Amount: '0' }, { Amount: '-1' }, { Amount: '1.5' }, { Date: '2026-02-30' }, { Description: ' ' }]) await assert.rejects(edit(SPEND, changes, T2), { code: 'INVALID_INPUT' });
  await assert.rejects(ctx.sheetsApi.updateTransactionsBatch([{ transactionId: 'W1', expectedUpdatedAt: T0, changes: { Amount: '1' } }], { changedAt: T2 }), { code: 'INVALID_CHANGES' });
});

test('W57: удалённая трата уходит из остатка и возвращается; остаток на начало исключить нельзя, изменить можно', async () => {
  const ctx = setup();
  await open(ctx);
  await spend(ctx);
  await editTransactions({ ...base(ctx, 'op-x', T2), reason: 'USER_EXCLUDED', items: [{ transactionId: SPEND, expectedUpdatedAt: T1, changes: { Status: 'Archived' } }] });
  assert.equal(await ctx.balance(), 100000);
  await assert.rejects(editTransactions({ ...base(ctx, 'op-y', T2), items: [{ transactionId: 'cash-opening', expectedUpdatedAt: T0, changes: { Status: 'Archived' } }] }), { code: 'CASH_OPENING' });
  await editTransactions({ ...base(ctx, 'op-z', T2), items: [{ transactionId: 'cash-opening', expectedUpdatedAt: T0, changes: { Amount: '0' } }] });
  assert.equal(await ctx.balance(), 0);
});

test('W58: снятие переходит на «Наличные» одной связанной парой, повтор ничего не добавляет', async () => {
  const ctx = setup();
  await assert.rejects(move(ctx), { code: 'NO_CASH_ACCOUNT' });
  await open(ctx);
  await move(ctx);
  const events = (await ctx.values('ChangeLog')).length;
  await move(ctx);
  assert.equal((await ctx.values('ChangeLog')).length, events);
  const [w, leg] = [await ctx.get('W1'), await ctx.get(LEG)];
  assert.deepEqual([w.TransferID, leg.TransferID, leg.Status, leg.Amount, leg.Direction, leg.Type, leg.Date], [LINK, LINK, 'Confirmed', 500000, 'Credit', 'Transfer', '2026-12-05']);
  assert.deepEqual((await ctx.values('Transfers')).map((item) => [item.TransferID, item.Status]), [[LINK, 'Confirmed']]);
  assert.equal(await ctx.balance(), 600000);
});

test('W58: обрыв на любом шаге лишних денег не даёт, повтор доводит до конца', async () => {
  // Записи подряд: событие, зачисление, события связи, Transfers, связь.
  for (let step = 1; step <= 5; step += 1) {
    let count = 0;
    let armed = false;
    const ctx = setup({ intercept: (url, init) => (armed && init?.method && init.method !== 'GET' && ++count === step ? Promise.resolve(denied) : null) });
    await open(ctx);
    armed = true;
    await assert.rejects(move(ctx), { code: 'FAILED' }, `шаг ${step}`);
    assert.equal(await ctx.balance(), 100000, `шаг ${step}: остаток не вырос`);
    armed = false;
    await move(ctx);
    assert.equal(await ctx.balance(), 600000, `шаг ${step}: повтор`);
    assert.equal((await ctx.values('Transactions')).filter((item) => item.TransactionID === LEG).length, 1);
    const ids = (await ctx.values('ChangeLog')).map((event) => event.ChangeID);
    assert.equal(new Set(ids).size, ids.length);
  }
});

test('W58: связь снимается только вместе с зачислением, потом её можно вернуть', async () => {
  const ctx = setup();
  await open(ctx);
  await move(ctx);
  const unlink = (changes) => editTransactions({ ...base(ctx, `op-u-${JSON.stringify(changes)}`, T2), reason: 'USER_UNLINKED_TRANSFER', items: [{ transactionId: 'W1', expectedUpdatedAt: T1, changes: { TransferID: '' } }, { transactionId: LEG, expectedUpdatedAt: T1, changes }] });
  await assert.rejects(unlink({ TransferID: '' }), { code: 'CASH_LEG' });
  await unlink({ TransferID: '', Status: 'Archived' });
  assert.equal(await ctx.balance(), 100000);
  await assert.rejects(editTransactions({ ...base(ctx, 'op-r', T2), items: [{ transactionId: LEG, expectedUpdatedAt: T2, changes: { Status: 'Confirmed' } }] }), { code: 'CASH_LEG' });
  await move(ctx, { expectedUpdatedAt: T2, operationId: 'op-again', now: '2026-12-14T11:00:00.000Z' });
  assert.equal(await ctx.balance(), 600000);
  assert.equal((await ctx.values('Transactions')).filter((item) => item.TransactionID === LEG).length, 1);
});

test('W58: изменённое или неподходящее снятие не переводится, лишней строки нет', async () => {
  const ctx = setup({ transactions: [tx('W1', { UpdatedAt: T2 }), tx('W2', { Currency: 'USD' }), tx('W3', { Type: 'Expense' })] });
  await open(ctx);
  await assert.rejects(move(ctx), { code: 'CONFLICT' });
  await assert.rejects(move(ctx, { transactionId: 'W2' }), { code: 'INVALID_INPUT' });
  await assert.rejects(move(ctx, { transactionId: 'W3' }), { code: 'INVALID_INPUT' });
  assert.equal((await ctx.values('Transactions')).length, 4);
});

test('W55: название и видимость счёта: первая правка создаёт строку, вторая меняет её, чужая правка — конфликт', async () => {
  const ctx = setup();
  const account = { bank: 'Kaspi', accountId: 'ACC-1', currency: 'KZT' };
  const save = (operationId, expected, next) => saveAccount({ ...base(ctx, operationId), account, expected, next });
  const blank = { name: '', active: true };
  await save('a', blank, { name: 'Зарплатная', active: true });
  await save('a', blank, { name: 'Зарплатная', active: true });
  const result = await save('b', { name: 'Зарплатная', active: true }, { name: 'Зарплатная', active: false });
  assert.deepEqual(result.accounts.map((item) => [item.AccountID, item.AccountName, item.IsActive]), [['ACC-1', 'Зарплатная', false]]);
  await assert.rejects(save('c', blank, { name: 'Другая', active: true }), { code: 'CONFLICT' });
  await assert.rejects(save('d', blank, { name: 'x'.repeat(41), active: true }), { code: 'INVALID_INPUT' });
  assert.deepEqual((await ctx.values('ChangeLog')).map((event) => [event.EntityType, event.Field, event.NewValue]), [['Account', 'AccountName', 'Зарплатная'], ['Account', 'IsActive', 'false']]);
});
