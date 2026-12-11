// W17/W18: решения по возможным дубликатам через настоящий createSheetsApi и имитацию таблицы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { loadPossibleDuplicates, resolvePossibleDuplicate } from '../js/duplicate-review.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const NOW = new Date('2026-12-10T12:00:00.000Z');

function tx(id, overrides = {}) {
  const values = {
    TransactionID: id, SourceTransactionID: '', Date: '2026-11-02', Time: '', Bank: 'Kaspi', AccountID: 'ACC-1',
    Description: `Покупка ${id}`, NormalizedDescription: `покупка ${id}`, Merchant: '', Amount: 731911, Currency: 'KZT',
    Direction: 'Debit', Type: 'Expense', CategoryID: '', SubcategoryID: '', TransferID: '', RelatedTransactionID: '',
    Fingerprint: `fp-${id}`, ImportID: 'IMP-OLD', Comment: '', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0,
    RelationshipStatus: 'NotLinked', ...overrides,
  };
  return SHEET_SCHEMAS.Transactions.map((key) => values[key] ?? '');
}

function pair(id, overrides = {}) {
  const values = {
    DuplicateCheckID: id, ImportID: 'IMP-NEW', DraftID: 'TX-NEW', ExistingTransactionID: 'TX-OLD', ExistingImportID: 'IMP-OLD',
    MatchMethod: 'Composite', MatchScore: 0.6, MatchDetails: '', Decision: 'Pending', ReviewedAt: '', Comment: '', ...overrides,
  };
  return SHEET_SCHEMAS.ImportDuplicates.map((key) => values[key] ?? '');
}

/** Строка ImportLog с заданным статусом (остальные поля пустые, счётчики 0). */
export function logRow(importId, status = 'CompletedWithWarnings') {
  const values = { ImportID: importId, ImportStatus: status, ImportedCount: 0, DuplicateCount: 0, ErrorCount: 0, WarningCount: 0 };
  return SHEET_SCHEMAS.ImportLog.map((key) => values[key] ?? '');
}

function setup({ transactions = [tx('TX-OLD'), tx('TX-NEW', { ImportID: 'IMP-NEW' })], duplicates = [pair('DUP-1')], changeLog = [], importLog = [logRow('IMP-OLD', 'Completed'), logRow('IMP-NEW')] } = {}) {
  const grids = readyGrids();
  grids.ImportLog.push(...importLog);
  grids.Transactions.push(...transactions);
  grids.ImportDuplicates.push(...duplicates);
  grids.ChangeLog.push(...changeLog);
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl: server.fetchImpl });
  const grid = (name) => server.state.sheets.find((sheet) => sheet.title === name).grid;
  const cell = (name, row, column) => grid(name)[row][SHEET_SCHEMAS[name].indexOf(column)];
  return { server, sheetsApi, grid, cell };
}

test('W17: список содержит только пары Composite с Decision Pending и обе операции', async () => {
  const { sheetsApi } = setup({ duplicates: [
    pair('DUP-1'),
    pair('DUP-2', { MatchMethod: 'Fingerprint' }),
    pair('DUP-3', { Decision: 'NotDuplicate' }),
  ] });
  const list = await loadPossibleDuplicates(sheetsApi);
  assert.equal(list.length, 1);
  assert.equal(list[0].duplicateCheckId, 'DUP-1');
  assert.equal(list[0].newTx.transactionId, 'TX-NEW');
  assert.equal(list[0].newTx.importId, 'IMP-NEW');
  assert.equal(list[0].existingTx.transactionId, 'TX-OLD');
  assert.equal(list[0].existingTx.amount, 731911);
});

test('W17: пара, у которой операции нет в Transactions, показывается с newTx = null', async () => {
  const { sheetsApi } = setup({ transactions: [tx('TX-OLD')] });
  const [item] = await loadPossibleDuplicates(sheetsApi);
  assert.equal(item.newTx, null);
  assert.equal(item.existingTx.transactionId, 'TX-OLD');
});

test('W17: «Не дубликат» меняет только Decision и ReviewedAt', async () => {
  const { server, sheetsApi, grid, cell } = setup();
  const before = JSON.stringify(grid('Transactions'));
  const result = await resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'NotDuplicate', now: NOW });
  assert.deepEqual(result, { duplicateCheckId: 'DUP-1', decision: 'NotDuplicate', archived: false, alreadyDecided: false });
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'NotDuplicate');
  assert.equal(cell('ImportDuplicates', 1, 'ReviewedAt'), NOW.toISOString());
  assert.equal(JSON.stringify(grid('Transactions')), before);
  assert.equal(grid('ChangeLog').length, 1);
  assert.equal(server.writes().length, 1);
});

test('W18: «Дубликат» переводит новую операцию в Archived, пишет ChangeLog и решение; старая не меняется', async () => {
  const { sheetsApi, grid, cell } = setup();
  const result = await resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW });
  assert.equal(result.archived, true);
  assert.equal(cell('Transactions', 2, 'Status'), 'Archived');
  assert.equal(cell('Transactions', 2, 'UpdatedAt'), NOW.toISOString());
  assert.equal(cell('Transactions', 1, 'Status'), 'Confirmed');
  assert.equal(cell('Transactions', 1, 'UpdatedAt'), T0);
  assert.equal(grid('ChangeLog').length, 2);
  const event = Object.fromEntries(SHEET_SCHEMAS.ChangeLog.map((key, index) => [key, grid('ChangeLog')[1][index]]));
  assert.equal(event.TransactionID, 'TX-NEW');
  assert.equal(event.Field, 'Status');
  assert.equal(event.OldValue, 'Confirmed');
  assert.equal(event.NewValue, 'Archived');
  assert.equal(event.RelatedEntityID, 'DUP-1');
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'Duplicate');
});

test('W18: после сбоя записи решения повтор доводит до конца без второго события и без второй правки операции', async () => {
  const { server, sheetsApi, grid, cell } = setup();
  // Третья запись (PUT решения) падает: операция уже Archived, событие уже в ChangeLog.
  server.fail('update', { status: 400, times: 1, skip: 1 });
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW }),
    (error) => error.name === 'DuplicateReviewError' && error.code === 'WRITE_FAILED',
  );
  assert.equal(cell('Transactions', 2, 'Status'), 'Archived');
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'Pending');
  const writesBefore = server.writes().length;
  const later = new Date('2026-12-10T12:05:00.000Z');
  const retry = await resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: later });
  assert.equal(retry.archived, false);
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'Duplicate');
  assert.equal(grid('ChangeLog').length, 2);
  assert.equal(cell('Transactions', 2, 'UpdatedAt'), NOW.toISOString());
  assert.equal(server.writes().length, writesBefore + 1);
});

test('W17: то же решение повторно — без записей; другое решение — DECISION_CONFLICT без записей', async () => {
  const { server, sheetsApi } = setup({ duplicates: [pair('DUP-1', { Decision: 'NotDuplicate', ReviewedAt: T0 })] });
  const same = await resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'NotDuplicate', now: NOW });
  assert.equal(same.alreadyDecided, true);
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW }),
    (error) => error.code === 'DECISION_CONFLICT',
  );
  assert.equal(server.writes().length, 0);
});

test('W17: пара не Composite и пара без новой операции не меняют таблицу', async () => {
  const notPossible = setup({ duplicates: [pair('DUP-1', { MatchMethod: 'Fingerprint' })] });
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi: notPossible.sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW }),
    (error) => error.code === 'NOT_POSSIBLE_DUPLICATE',
  );
  assert.equal(notPossible.server.writes().length, 0);
  const missing = setup({ transactions: [tx('TX-OLD')] });
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi: missing.sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW }),
    (error) => error.code === 'TRANSACTION_NOT_FOUND',
  );
  assert.equal(missing.server.writes().length, 0);
});

test('W18: операция не Confirmed (например, Review) не исключается', async () => {
  const { server, sheetsApi } = setup({ transactions: [tx('TX-OLD'), tx('TX-NEW', { ImportID: 'IMP-NEW', Status: 'Review' })] });
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW }),
    (error) => error.code === 'STATUS_CONFLICT',
  );
  assert.equal(server.writes().length, 0);
});

test('W17: updateDuplicateDecision не пишет в строку, сместившуюся между чтениями', async () => {
  const { server, sheetsApi, cell } = setup();
  let reads = 0;
  const original = server.fetchImpl;
  const moving = async (url, init = {}) => {
    // Перед вторым (контрольным) чтением кто-то вставил строку выше: номер строки пары сдвинулся.
    if ((init.method ?? 'GET') === 'GET' && String(url).includes('ImportDuplicates')) {
      reads += 1;
      if (reads === 2) server.state.sheets.find((s) => s.title === 'ImportDuplicates').grid.splice(1, 0, pair('DUP-0'));
    }
    return original(url, init);
  };
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'token', fetchImpl: moving });
  await assert.rejects(api.updateDuplicateDecision('DUP-1', { decision: 'NotDuplicate', reviewedAt: NOW.toISOString() }), (error) => error.code === 'ROW_MOVED_CONFLICT');
  assert.equal(server.writes().length, 0);
  assert.equal(cell('ImportDuplicates', 2, 'Decision'), 'Pending');
  void sheetsApi;
});

// ---------- исправления по ревью ----------

test('W17: пара незавершённого (Processing) импорта не показывается и не решается', async () => {
  const { server, sheetsApi } = setup({ importLog: [logRow('IMP-OLD', 'Completed'), logRow('IMP-NEW', 'Processing')] });
  assert.deepEqual(await loadPossibleDuplicates(sheetsApi), []);
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW, locks: null }),
    (error) => error.code === 'IMPORT_NOT_FINISHED',
  );
  assert.equal(server.writes().length, 0);
});

test('W18: «Не дубликат» после незавершённого «Дубликат» запрещён (ALREADY_ARCHIVED), «Дубликат» его завершает', async () => {
  const { server, sheetsApi, cell } = setup({ transactions: [tx('TX-OLD'), tx('TX-NEW', { ImportID: 'IMP-NEW', Status: 'Archived' })] });
  const [item] = await loadPossibleDuplicates(sheetsApi);
  assert.equal(item.newTx.status, 'Archived');
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'NotDuplicate', now: NOW, locks: null }),
    (error) => error.code === 'ALREADY_ARCHIVED',
  );
  assert.equal(server.writes().length, 0);
  await resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW, locks: null });
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'Duplicate');
});

test('W18: два одновременных «Дубликат» по одной паре дают одно событие ChangeLog и одно решение', async () => {
  const { sheetsApi, grid, cell } = setup();
  const run = () => resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW, locks: null });
  const results = await Promise.allSettled([run(), run()]);
  assert.ok(results.some((r) => r.status === 'fulfilled'));
  assert.equal(grid('ChangeLog').length, 2);
  assert.equal(cell('Transactions', 2, 'Status'), 'Archived');
  assert.equal(cell('ImportDuplicates', 1, 'Decision'), 'Duplicate');
  // Повтор после любого исхода — без новых записей.
  const again = await run();
  assert.equal(again.alreadyDecided, true);
});

test('W18: операция, связанная с переводом, не исключается (TRANSFER_LINKED)', async () => {
  const { server, sheetsApi } = setup({ transactions: [tx('TX-OLD'), tx('TX-NEW', { ImportID: 'IMP-NEW', TransferID: 'TRF-1', Type: 'Transfer' })] });
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW, locks: null }),
    (error) => error.code === 'TRANSFER_LINKED',
  );
  assert.equal(server.writes().length, 0);
});

test('W18: занятый замок записи (другая вкладка) — IN_PROGRESS без обращений к таблице', async () => {
  const { server, sheetsApi } = setup();
  const busyLocks = { request: async (name, options, callback) => callback(null) };
  const before = server.log.length;
  await assert.rejects(
    resolvePossibleDuplicate({ sheetsApi, duplicateCheckId: 'DUP-1', decision: 'Duplicate', now: NOW, locks: busyLocks }),
    (error) => error.code === 'IN_PROGRESS',
  );
  assert.equal(server.log.length, before);
});
