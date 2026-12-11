// W23: имитация Google Таблиц отдаёт значения так же, как настоящий values.get.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asReturned, createFakeSheets, readyGrids } from './fake-sheets.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';

test('W23: пустые ячейки в конце строки и пустые строки в конце листа не возвращаются, пустая строка в середине — []', () => {
  assert.deepEqual(asReturned([['A', 'B', ''], ['', null, undefined], ['C', '', 'D', ''], [], ['', '']]), [['A', 'B'], [], ['C', '', 'D']]);
  assert.deepEqual(asReturned(undefined), []);
  assert.deepEqual(asReturned([[0, false, '']]), [[0, false]], 'ноль и false — не пустые');
});

test('W23: чтение через sheets-api после обрезки — строка с пустым хвостом читается целиком, пустые поля пустые', async () => {
  const grids = readyGrids();
  const headers = SHEET_SCHEMAS.ImportDuplicates;
  const full = headers.map((h) => ({ DuplicateCheckID: 'dup-1', ImportID: 'imp-1', DraftID: 'tx-1', MatchMethod: 'Composite', MatchScore: 0.6, Decision: 'Pending' }[h] ?? ''));
  grids.ImportDuplicates.push(full, [], ['', '']);
  const fake = createFakeSheets({ titles: Object.keys(grids), grids });
  const api = createSheetsApi({ spreadsheetId: 'test-spreadsheet-id', getAccessToken: async () => 'token', fetchImpl: fake.fetchImpl });
  const { rows } = await api.readSheet('ImportDuplicates');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].values.Decision, 'Pending');
  assert.equal(rows[0].values.Comment ?? '', '');
});

test('W23: appendCells пишет после последней строки с данными, пустые строки в конце листа переиспользуются', async () => {
  const grids = readyGrids();
  grids.ChangeLog.push([], ['', '']);
  const fake = createFakeSheets({ titles: Object.keys(grids), grids });
  const api = createSheetsApi({ spreadsheetId: 'test-spreadsheet-id', getAccessToken: async () => 'token', fetchImpl: fake.fetchImpl });
  const headers = SHEET_SCHEMAS.ChangeLog;
  const change = Object.fromEntries(headers.map((h) => [h, '']));
  Object.assign(change, { ChangeID: 'ch-1', ChangeGroupID: 'grp-1', EntityType: 'Transaction', EntityID: 'tx-1', TransactionID: 'tx-1', Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', ChangeType: 'Update', ChangedAt: '2026-12-11T10:00:00.000Z', ChangedBy: 'User', Source: 'UI / UserAction' });
  await api.appendRowsBatch('ChangeLog', [change]);
  const sheet = fake.state.sheets.find((s) => s.title === 'ChangeLog');
  assert.equal(sheet.grid.length, 2, 'строка встала сразу под заголовком');
  const { rows } = await api.readSheet('ChangeLog');
  assert.equal(rows[0].rowNumber, 2);
  assert.equal(rows[0].values.ChangeID, 'ch-1');
});
