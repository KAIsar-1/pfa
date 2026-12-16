// Депозиты без выписок (16.12.2026): создание, проценты, корректировка, переводы карта ↔ депозит. Синтетические данные.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { editTransactions, pairTransferId } from '../js/transaction-edit.js';
import { addDepositEntry, createDepositAccount, moveToDeposit } from '../js/cash-operations.js';
import { depositBalance, depositsOf, isDepositManual, legMatches, looksLikeDeposit } from '../js/deposit-account.js';
import { isManualRow } from '../js/cash-account.js';
import { depositMemory, reviewCards } from '../ui/review-model.js';
import { toItem } from '../ui/operations-model.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:05:00.000Z';
const row = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, overrides = {}) => row('Transactions', {
  TransactionID: id, Date: '2026-12-05', Bank: 'Kaspi', AccountID: 'ACC-1', Description: 'Перевод с депозита', NormalizedDescription: 'перевод с депозита',
  Amount: 200000, Currency: 'KZT', Direction: 'Credit', Type: 'Transfer', Fingerprint: `fp-${id}`, ImportID: 'IMP-A', Status: 'Confirmed',
  CreatedAt: T0, UpdatedAt: T0, RelationshipStatus: 'NotLinked', ...overrides,
});
const ACCOUNT = { bank: 'Halyk', accountId: 'deposit-0a1b2c3d' };
const OUT_LEG = 'deposit-0a1b2c3d-out-IN1';
const IN_LEG = 'deposit-0a1b2c3d-in-OUT1';

function setup({ transactions = [tx('IN1'), tx('OUT1', { Direction: 'Debit', Description: 'Пополнение депозита', NormalizedDescription: 'пополнение депозита', Amount: 50000 })] } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...transactions);
  grids.ImportLog.push(row('ImportLog', { ImportID: 'IMP-A', Bank: 'Kaspi', AccountID: 'ACC-1', Filename: 'a.pdf', FileHash: 'h', ImportDate: T0, ImportStatus: 'Completed' }));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl: server.fetchImpl, sleep: async () => {} });
  const values = async (sheet) => (await sheetsApi.readSheet(sheet)).rows.map((item) => item.values);
  const get = async (id) => (await values('Transactions')).find((item) => item.TransactionID === id);
  return { sheetsApi, values, get, balance: async () => depositBalance(await values('Transactions'), ACCOUNT.bank, ACCOUNT.accountId).minor };
}
const base = (ctx, operationId = 'op', now = T1) => ({ sheetsApi: ctx.sheetsApi, operationId, now, locks: null });
const open = (ctx, openingMinor = 1000000) => createDepositAccount({ ...base(ctx, 'op-open', T0), account: ACCOUNT, name: 'Депозит Halyk', openingMinor, date: '2026-12-01' });

test('депозит: создаётся с остатком на начало и названием; повтор второй строки не создаёт', async () => {
  const ctx = setup();
  await open(ctx);
  await open(ctx);
  const rows = (await ctx.values('Transactions')).filter((v) => v.AccountID === ACCOUNT.accountId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Type, 'OpeningBalance');
  assert.deepEqual((await ctx.values('Accounts')).map((v) => [v.Bank, v.AccountID, v.AccountName]), [['Halyk', 'deposit-0a1b2c3d', 'Депозит Halyk']]);
  assert.equal(await ctx.balance(), 1000000);
  assert.deepEqual(depositsOf(await ctx.values('Transactions')).map((d) => d.key), ['Halyk|deposit-0a1b2c3d']);
  await assert.rejects(createDepositAccount({ ...base(ctx), account: { bank: 'Halyk', accountId: 'deposit-XYZ' }, name: 'x', openingMinor: 1, date: '2026-12-01' }), { code: 'INVALID_INPUT' });
});

test('депозит: перевод с депозита на карту уменьшает остаток, с карты на депозит — увеличивает; связь снимается', async () => {
  const ctx = setup();
  await open(ctx);
  await moveToDeposit({ ...base(ctx, 'op-m1'), account: ACCOUNT, transactionId: 'IN1', expectedUpdatedAt: T0 });
  assert.equal(await ctx.balance(), 800000);
  const leg = await ctx.get(OUT_LEG);
  assert.equal(leg.Direction, 'Debit');
  assert.equal(leg.TransferID, pairTransferId(OUT_LEG, 'IN1'));
  assert.equal((await ctx.get('IN1')).TransferID, pairTransferId(OUT_LEG, 'IN1'));
  await moveToDeposit({ ...base(ctx, 'op-m2'), account: ACCOUNT, transactionId: 'OUT1', expectedUpdatedAt: T0 });
  assert.equal(await ctx.balance(), 850000);
  assert.equal((await ctx.get(IN_LEG)).TransferID, pairTransferId('OUT1', IN_LEG));
  // повтор той же связи ничего не добавляет
  await moveToDeposit({ ...base(ctx, 'op-m2'), account: ACCOUNT, transactionId: 'OUT1', expectedUpdatedAt: T0 });
  assert.equal(await ctx.balance(), 850000);
  // снять связь: сторона депозита уходит из остатка вместе со связью
  const unlink = (changes) => editTransactions({ ...base(ctx, `op-u-${JSON.stringify(changes)}`, T2), reason: 'USER_UNLINKED_TRANSFER', items: [{ transactionId: 'IN1', expectedUpdatedAt: T1, changes: { TransferID: '' } }, { transactionId: OUT_LEG, expectedUpdatedAt: T1, changes }] });
  await assert.rejects(unlink({ TransferID: '' }), { code: 'CASH_LEG' });
  await unlink({ TransferID: '', Status: 'Archived' });
  assert.equal(await ctx.balance(), 1050000);
});

test('депозит: проценты — доход; корректировка — не расход; сумму можно поправить; без депозита не пишется', async () => {
  const ctx = setup();
  const interest = (extra = {}) => addDepositEntry({ ...base(ctx, 'op-int'), account: ACCOUNT, entryId: 'deposit-0a1b2c3d-int-00000001', kind: 'interest', amountMinor: 12345, date: '2026-12-10', ...extra });
  await assert.rejects(interest(), { code: 'NO_CASH_ACCOUNT' });
  await open(ctx);
  await interest();
  await interest();
  assert.equal(await ctx.balance(), 1012345);
  const row1 = await ctx.get('deposit-0a1b2c3d-int-00000001');
  assert.deepEqual([row1.Type, row1.Direction, row1.Description], ['Income', 'Credit', 'Проценты по депозиту']);
  assert.ok(isManualRow(row1) && isDepositManual(row1));
  await addDepositEntry({ ...base(ctx, 'op-adj'), account: ACCOUNT, entryId: 'deposit-0a1b2c3d-adj-00000002', kind: 'adjust', amountMinor: 2345, date: '2026-12-11' });
  const adj = await ctx.get('deposit-0a1b2c3d-adj-00000002');
  assert.deepEqual([adj.Type, adj.Direction], ['Transfer', 'Debit']);
  assert.equal(await ctx.balance(), 1010000);
  await editTransactions({ ...base(ctx, 'op-fix', T2), reason: 'USER_EDIT', items: [{ transactionId: 'deposit-0a1b2c3d-int-00000001', expectedUpdatedAt: T1, changes: { Amount: '10000' } }] });
  assert.equal(await ctx.balance(), 1007655);
  await assert.rejects(addDepositEntry({ ...base(ctx, 'op-bad'), account: ACCOUNT, entryId: 'deposit-0a1b2c3d-int-1', kind: 'interest', amountMinor: 1, date: '2026-12-11' }), { code: 'INVALID_INPUT' });
});

test('депозит: сторона перевода подходит только к своей операции; слова «депозит» узнаются', () => {
  const leg = { ImportID: '', AccountID: 'deposit-0a1b2c3d', TransactionID: 'deposit-0a1b2c3d-in-A' };
  assert.equal(legMatches({ TransactionID: 'A' }, leg), true);
  assert.equal(legMatches({ TransactionID: 'B' }, leg), false);
  assert.ok(looksLikeDeposit('Пополнение депозита'));
  assert.ok(looksLikeDeposit('Перевод на сберегательный счёт'));
  assert.ok(!looksLikeDeposit('Перевод Айгерим'));
});

test('«Проверка»: перевод, похожий на депозит, спрашивается только когда депозит есть; прошлый выбор запоминается', async () => {
  const ctx = setup({ transactions: [
    tx('IN1'), tx('IN2', { Date: '2026-12-08' }), tx('P2P', { Description: 'Перевод Айгерим', NormalizedDescription: 'перевод айгерим' }),
  ] });
  const cards = async () => reviewCards((await ctx.sheetsApi.readSheet('Transactions')).rows.map(toItem), { events: await ctx.values('ChangeLog'), imports: await ctx.values('ImportLog') });
  assert.equal((await cards()).filter((card) => card.deposit).length, 0, 'депозита нет — вопроса нет');
  await open(ctx);
  const first = (await cards()).filter((card) => card.deposit);
  assert.deepEqual(first.map((card) => [card.ops[0].id, card.suggested]).sort(), [['IN1', ''], ['IN2', '']]);
  await moveToDeposit({ ...base(ctx, 'op-m1'), account: ACCOUNT, transactionId: 'IN1', expectedUpdatedAt: T0 });
  const items = (await ctx.sheetsApi.readSheet('Transactions')).rows.map(toItem);
  assert.equal(depositMemory(items).size, 1);
  const next = (await cards()).filter((card) => card.deposit);
  assert.deepEqual(next.map((card) => [card.ops[0].id, card.suggested]), [['IN2', 'Halyk|deposit-0a1b2c3d']]);
});
