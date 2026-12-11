// QUEUE-13: отмена подтверждённого импорта через настоящий createSheetsApi и имитацию таблицы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { cancelImport, loadRecentImports, cancelReason } from '../js/import-cancel.js';
import { loadPossibleDuplicates, resolvePossibleDuplicate } from '../js/duplicate-review.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const NOW = new Date('2026-12-10T12:00:00.000Z');

function tx(id, importId, overrides = {}) {
  const values = {
    TransactionID: id, SourceTransactionID: '', Date: '2026-11-02', Time: '', Bank: 'Kaspi', AccountID: 'ACC-1',
    Description: `Покупка ${id}`, NormalizedDescription: `покупка ${id}`, Merchant: '', Amount: 1000, Currency: 'KZT',
    Direction: 'Debit', Type: 'Expense', CategoryID: '', SubcategoryID: '', TransferID: '', RelatedTransactionID: '',
    Fingerprint: `fp-${id}`, ImportID: importId, Comment: '', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0,
    RelationshipStatus: 'NotLinked', ...overrides,
  };
  return SHEET_SCHEMAS.Transactions.map((key) => values[key] ?? '');
}
function logRow(importId, status = 'Completed', overrides = {}) {
  const values = { ImportID: importId, Bank: 'Kaspi', AccountID: 'ACC-1', Filename: `${importId}.pdf`, FileHash: `hash-${importId}`,
    ImportDate: T0, ImportStatus: status, ImportedCount: 0, DuplicateCount: 0, ErrorCount: 0, WarningCount: 0, Warnings: '', ...overrides };
  return SHEET_SCHEMAS.ImportLog.map((key) => values[key] ?? '');
}
function pair(id, overrides = {}) {
  const values = { DuplicateCheckID: id, ImportID: 'IMP-B', DraftID: 'B1', ExistingTransactionID: 'A1', ExistingImportID: 'IMP-A',
    MatchMethod: 'Fingerprint', MatchScore: 1, MatchDetails: '', Decision: 'Pending', ReviewedAt: '', Comment: '', ...overrides };
  return SHEET_SCHEMAS.ImportDuplicates.map((key) => values[key] ?? '');
}

function setup({ importLog = [logRow('IMP-A')], transactions = [tx('A1', 'IMP-A'), tx('A2', 'IMP-A'), tx('X1', 'IMP-X')], duplicates = [], changeLog = [] } = {}) {
  const grids = readyGrids();
  grids.ImportLog.push(...importLog);
  grids.Transactions.push(...transactions);
  grids.ImportDuplicates.push(...duplicates);
  grids.ChangeLog.push(...changeLog);
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl: server.fetchImpl, sleep: async () => {} });
  const grid = (name) => server.state.sheets.find((sheet) => sheet.title === name).grid;
  const col = (name, column) => SHEET_SCHEMAS[name].indexOf(column);
  const statusOf = (id) => grid('Transactions').find((r) => r[0] === id)[col('Transactions', 'Status')];
  const logStatus = (id) => grid('ImportLog').find((r) => r[0] === id)[col('ImportLog', 'ImportStatus')];
  return { server, sheetsApi, grid, col, statusOf, logStatus };
}

test('W28: archiveImportTransactions помечает только Confirmed операции этого импорта, RAW, с проверкой', async () => {
  const { server, sheetsApi, statusOf, grid, col } = setup({ transactions: [tx('A1', 'IMP-A'), tx('A2', 'IMP-A', { Status: 'Archived' }), tx('X1', 'IMP-X')] });
  const result = await sheetsApi.archiveImportTransactions('IMP-A', { changedAt: NOW.toISOString() });
  assert.equal(result.archivedCount, 1);
  assert.equal(statusOf('A1'), 'Archived');
  assert.equal(statusOf('X1'), 'Confirmed');
  assert.equal(grid('Transactions').find((r) => r[0] === 'A1')[col('Transactions', 'UpdatedAt')], NOW.toISOString());
  assert.equal(grid('Transactions').find((r) => r[0] === 'A1')[col('Transactions', 'Description')], 'Покупка A1');
  const write = server.writes().find((entry) => entry.url.includes('/values:batchUpdate'));
  const body = JSON.parse(write.body);
  assert.equal(body.valueInputOption, 'RAW');
  assert.deepEqual(body.data.map((item) => item.range), ["'Transactions'!U2", "'Transactions'!W2"]);
  const again = await sheetsApi.archiveImportTransactions('IMP-A', { changedAt: NOW.toISOString() });
  assert.equal(again.archivedCount, 0);
});

test('W28: связанная с переводом операция останавливает пометку до записи', async () => {
  const { server, sheetsApi } = setup({ transactions: [tx('A1', 'IMP-A', { TransferID: 'TR-1' })] });
  await assert.rejects(sheetsApi.archiveImportTransactions('IMP-A', { changedAt: NOW.toISOString() }), { code: 'TRANSFER_LINKED' });
  assert.equal(server.writes().length, 0);
});

test('W28: cancelImportLog переводит только завершённый импорт в Cancelled', async () => {
  const { sheetsApi, logStatus } = setup({ importLog: [logRow('IMP-A'), logRow('IMP-P', 'Processing')] });
  await sheetsApi.cancelImportLog('IMP-A', { warnings: 'Отменён' });
  assert.equal(logStatus('IMP-A'), 'Cancelled');
  await assert.rejects(sheetsApi.cancelImportLog('IMP-P'), { code: 'IMPORT_STATUS_CONFLICT' });
  await assert.rejects(sheetsApi.cancelImportLog('IMP-A'), { code: 'IMPORT_STATUS_CONFLICT' });
  await assert.rejects(sheetsApi.updateImportLogStatus('IMP-A', { ImportStatus: 'Cancelled' }), { code: 'INVALID_IMPORT_STATUS' });
});

test('W29: список — новые сверху, только завершённые и отменённые, с числом операций', async () => {
  const { sheetsApi } = setup({ importLog: [logRow('IMP-A'), logRow('IMP-P', 'Processing', { AccountID: 'ACC-9' }), logRow('IMP-S', 'Superseded'), logRow('IMP-C', 'Cancelled'), logRow('IMP-X', 'CompletedWithWarnings')] });
  const list = await loadRecentImports(sheetsApi);
  assert.deepEqual(list.map((item) => item.importId), ['IMP-X', 'IMP-C', 'IMP-A']);
  const a = list.find((item) => item.importId === 'IMP-A');
  assert.equal(a.operationCount, 2);
  assert.equal(a.canCancel, true);
  assert.equal(a.filename, 'IMP-A.pdf');
  assert.equal(list.find((item) => item.importId === 'IMP-C').canCancel, false);
});

test('W29: отмена запрещена, если более поздний импорт пропустил операции как дубли', async () => {
  const importLog = [logRow('IMP-A'), logRow('IMP-B')];
  for (const [duplicates, blocked] of [
    [[pair('D1')], true],
    [[pair('D1', { MatchMethod: 'SourceID' })], true],
    [[pair('D1', { MatchMethod: 'Composite', Decision: 'Duplicate' })], true],
    [[pair('D1', { MatchMethod: 'Composite' })], false],
    [[pair('D1', { MatchMethod: 'Composite', Decision: 'NotDuplicate' })], false],
  ]) {
    const { sheetsApi, server } = setup({ importLog, duplicates });
    const a = (await loadRecentImports(sheetsApi)).find((item) => item.importId === 'IMP-A');
    assert.equal(a.canCancel, !blocked);
    if (blocked) {
      assert.equal(a.block.code, 'LATER_IMPORT_DEPENDS');
      assert.match(a.block.message, /IMP-B\.pdf/);
      await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }), { code: 'LATER_IMPORT_DEPENDS' });
      assert.equal(server.writes().length, 0);
    }
  }
  // После отмены более позднего импорта ранний снова можно отменить.
  const { sheetsApi } = setup({ importLog: [logRow('IMP-A'), logRow('IMP-B', 'Cancelled')], duplicates: [pair('D1')] });
  assert.equal((await loadRecentImports(sheetsApi)).find((item) => item.importId === 'IMP-A').canCancel, true);
});

test('W29: отмена запрещена, если операция связана с переводом', async () => {
  const { sheetsApi } = setup({ transactions: [tx('A1', 'IMP-A', { TransferID: 'TR-1' })] });
  const [a] = await loadRecentImports(sheetsApi);
  assert.equal(a.block.code, 'TRANSFER_LINKED');
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }), { code: 'TRANSFER_LINKED' });
});

test('W29: отмена архивирует операции, пишет ChangeLog и ставит Cancelled; повтор ничего не меняет', async () => {
  const { server, sheetsApi, grid, col, statusOf, logStatus } = setup();
  const result = await cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null });
  assert.deepEqual(result, { importId: 'IMP-A', archivedCount: 2, alreadyCancelled: false });
  assert.equal(statusOf('A1'), 'Archived');
  assert.equal(statusOf('A2'), 'Archived');
  assert.equal(statusOf('X1'), 'Confirmed');
  assert.equal(logStatus('IMP-A'), 'Cancelled');
  assert.match(grid('ImportLog')[1][col('ImportLog', 'Warnings')], /^Отменён 2026-12-10T12:00:00\.000Z/);
  const events = grid('ChangeLog').slice(1);
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e[col('ChangeLog', 'Reason')] === cancelReason('IMP-A') && e[col('ChangeLog', 'NewValue')] === 'Archived'));
  assert.equal(new Set(events.map((e) => e[col('ChangeLog', 'ChangeGroupID')])).size, 1);
  const snapshot = server.snapshot();
  const again = await cancelImport({ sheetsApi, importId: 'IMP-A', now: new Date('2026-12-11T00:00:00Z'), locks: null });
  assert.equal(again.alreadyCancelled, true);
  assert.equal(server.snapshot(), snapshot);
  const [entry] = await loadRecentImports(sheetsApi);
  assert.equal(entry.status, 'Cancelled');
  assert.equal(entry.operationCount, 0);
  assert.equal(entry.archivedCount, 2);
});

test('W29: сбой пометки операций — повтор продолжает с теми же событиями и временем', async () => {
  const { server, sheetsApi, grid, col, statusOf, logStatus } = setup();
  server.fail('headers', { status: 500, times: 1 });
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }), (error) => error.code === 'FAILED');
  assert.equal(grid('ChangeLog').length - 1, 2);
  assert.equal(statusOf('A1'), 'Confirmed');
  assert.equal(logStatus('IMP-A'), 'Completed');
  const [pending] = await loadRecentImports(sheetsApi);
  assert.equal(pending.cancelPending, true);
  await cancelImport({ sheetsApi, importId: 'IMP-A', now: new Date('2026-12-10T13:00:00Z'), locks: null });
  assert.equal(grid('ChangeLog').length - 1, 2, 'события не дописаны второй раз');
  assert.equal(statusOf('A1'), 'Archived');
  assert.equal(logStatus('IMP-A'), 'Cancelled');
  assert.equal(grid('Transactions').find((r) => r[0] === 'A1')[col('Transactions', 'UpdatedAt')], NOW.toISOString());
});

test('W29: сбой после пометки — повтор только ставит Cancelled', async () => {
  const { server, sheetsApi, grid, statusOf, logStatus } = setup();
  server.fail('update', { status: 500, times: 1 });
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }));
  assert.equal(statusOf('A1'), 'Archived');
  assert.equal(logStatus('IMP-A'), 'Completed');
  const writesBefore = server.writes().length;
  await cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null });
  assert.equal(logStatus('IMP-A'), 'Cancelled');
  assert.equal(grid('ChangeLog').length - 1, 2);
  assert.equal(server.writes().length - writesBefore, 1, 'только запись ImportLog');
});

test('W29: занятая другой вкладкой запись — отмена не начинается', async () => {
  const { server, sheetsApi } = setup();
  const locks = { request: async (name, options, callback) => callback(null) };
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks }), { code: 'IN_PROGRESS' });
  assert.equal(server.writes().length, 0);
});

test('W29: незавершённый импорт и неизвестный ImportID не отменяются', async () => {
  const { sheetsApi } = setup({ importLog: [logRow('IMP-A', 'Processing')] });
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }), { code: 'NOT_FINISHED' });
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-Z', now: NOW, locks: null }), { code: 'NOT_FOUND' });
});

test('W30: пары с операцией отменённого импорта скрыты, решение по ним запрещено', async () => {
  const { sheetsApi } = setup({
    importLog: [logRow('IMP-A', 'Cancelled'), logRow('IMP-B')],
    transactions: [tx('A1', 'IMP-A', { Status: 'Archived' }), tx('B1', 'IMP-B')],
    duplicates: [pair('D1', { MatchMethod: 'Composite' })],
  });
  assert.deepEqual(await loadPossibleDuplicates(sheetsApi), []);
  await assert.rejects(resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'D1', decision: 'Duplicate', now: NOW, locks: null }), { code: 'EXISTING_CANCELLED' });
});

test('ревью 1: незавершённый импорт того же счёта запрещает отмену', async () => {
  const { sheetsApi, server } = setup({ importLog: [logRow('IMP-A'), logRow('IMP-B', 'Processing')], transactions: [tx('A1', 'IMP-A'), tx('B2', 'IMP-B')] });
  const a = (await loadRecentImports(sheetsApi)).find((item) => item.importId === 'IMP-A');
  assert.equal(a.canCancel, false);
  assert.equal(a.block.code, 'IMPORT_IN_PROGRESS');
  await assert.rejects(cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null }), { code: 'IMPORT_IN_PROGRESS' });
  assert.equal(server.writes().length, 0);
  // Незавершённый импорт другого счёта не мешает.
  const other = setup({ importLog: [logRow('IMP-A'), logRow('IMP-B', 'Processing', { AccountID: 'ACC-2' })] });
  assert.equal((await loadRecentImports(other.sheetsApi)).find((item) => item.importId === 'IMP-A').canCancel, true);
});

test('ревью 2: начатое решение «Дубликат» (новая операция уже Archived) запрещает отмену', async () => {
  const { sheetsApi } = setup({
    importLog: [logRow('IMP-A'), logRow('IMP-B')],
    transactions: [tx('A1', 'IMP-A'), tx('B1', 'IMP-B', { Status: 'Archived' })],
    duplicates: [pair('D1', { MatchMethod: 'Composite' })],
  });
  const a = (await loadRecentImports(sheetsApi)).find((item) => item.importId === 'IMP-A');
  assert.equal(a.block?.code, 'LATER_IMPORT_DEPENDS');
});

test('ревью 3: пара с уже исключённой существующей операцией скрыта, «Дубликат» по ней запрещён', async () => {
  const { sheetsApi, statusOf } = setup({
    importLog: [logRow('IMP-A'), logRow('IMP-B')],
    transactions: [tx('A1', 'IMP-A', { Status: 'Archived' }), tx('B1', 'IMP-B')],
    duplicates: [pair('D1', { MatchMethod: 'Composite' })],
  });
  assert.deepEqual(await loadPossibleDuplicates(sheetsApi), []);
  await assert.rejects(resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'D1', decision: 'Duplicate', now: NOW, locks: null }), { code: 'EXISTING_ARCHIVED' });
  assert.equal(statusOf('B1'), 'Confirmed');
});

test('ревью 5: часть событий уже записана — дописываются только недостающие', async () => {
  const { sheetsApi, grid, col } = setup();
  const first = setup();
  await cancelImport({ sheetsApi: first.sheetsApi, importId: 'IMP-A', now: NOW, locks: null });
  const oneEvent = first.grid('ChangeLog')[1];
  grid('ChangeLog').push([...oneEvent]);
  await cancelImport({ sheetsApi, importId: 'IMP-A', now: NOW, locks: null });
  const ids = grid('ChangeLog').slice(1).map((row) => row[col('ChangeLog', 'ChangeID')]);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);
});
