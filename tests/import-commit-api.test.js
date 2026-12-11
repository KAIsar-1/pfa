import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { buildPreviewFromParsed } from '../ui/import-page.js';
import { commitImport as lockedCommitImport } from '../js/import-commit.js';
import { cellValue, asReturned } from './fake-sheets.js';

// W13: these tests run calls one after another; the browser lock is off so that a test that does not
// await its import cannot leave the lock held for the next one.
const commitImport = (options) => lockedCommitImport({ locks: null, ...options });

const token = 'integration-token';
const fileInfo = { name: 'integration.pdf', size: 123, hash: 'b'.repeat(64) };
const info = { periodStart: '2026-12-01', periodEnd: '2026-12-31', totalDebit: '100,00', totalCredit: '0,00', openingBalance: '1000,00', closingBalance: '900,00' };
const tx = {
  bank: 'Kaspi', accountId: 'ACC-1', date: '2026-12-01', time: '10:00:00', amount: '100,00',
  currency: 'KZT', direction: 'Debit', type: 'Expense', description: 'Покупка', sourceTransactionId: null,
};
let id = 0;
const makePreview = async (importId = 'IMP-API') => buildPreviewFromParsed(
  { parsed: [tx], expected: {}, info, unmapped: [], warnings: [] },
  { importId, idFactory: () => `draft-api-${++id}` },
);
const response = (payload = {}, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return payload; } });

function sheetsServer({ failBeforeAppend = null, loseAppendResponseAfterWrite = null, mismatchAfterAppend = null,
  failAfterAppendRead = null, failImportLogPut = false, loseImportLogPutResponse = false,
  failImportLogVerifyRead = false, failFirstRead = false, getAccessToken = async () => token } = {}) {
  const data = Object.fromEntries(Object.entries(SHEET_SCHEMAS).map(([name, headers]) => [name, [ [...headers] ]]));
  const calls = [];
  const countBySheet = (name) => Math.max(0, data[name].length - 1);
  const fetchImpl = async (urlString, init = {}) => {
    const url = new URL(String(urlString));
    const names = Object.keys(SHEET_SCHEMAS);
    if (url.searchParams.get('fields')?.startsWith('spreadsheetId')) return response({ sheets: names.map((title, index) => ({ properties: { sheetId: index + 1, title, index } })) });
    let sheetName; let range; let method; let body;
    if (url.pathname.endsWith(':batchUpdate') && String(init.body ?? '').includes('"appendCells"')) {
      // W19: rows are added with appendCells; handled below as the POST of that sheet.
      const { appendCells } = JSON.parse(init.body).requests[0];
      sheetName = names[appendCells.sheetId - 1]; range = ''; method = 'POST';
      body = { values: appendCells.rows.map((row) => row.values.map(cellValue)) };
    } else {
      const valuesPath = url.pathname.split('/values/')[1];
      if (!valuesPath) return response({ error: 'unsupported endpoint' }, 404);
      const decoded = decodeURIComponent(valuesPath);
      const match = decoded.match(/^'?([^']+)'?!([^!]*)$/);
      if (!match) return response({}, 400);
      sheetName = match[1];
      range = match[2];
      method = init.method ?? 'GET';
      body = init.body ? JSON.parse(init.body) : null;
    }
    calls.push({ method, sheetName, range, body });

    if (method === 'GET') {
      if (failFirstRead) {
        failFirstRead = false;
        throw new Error('injected initial read failure');
      }
      if (failAfterAppendRead === sheetName && calls.some((c) => c.method === 'POST' && c.sheetName === sheetName)) {
        failAfterAppendRead = null;
        throw new Error('injected verification read failure');
      }
      if (sheetName === 'ImportLog' && failImportLogVerifyRead && calls.some((c) => c.method === 'PUT')) {
        failImportLogVerifyRead = false;
        throw new Error('injected ImportLog verification read failure');
      }
      const rows = data[sheetName] ?? [];
      const start = Number(range.match(/A(\d+)/)?.[1] ?? 1);
      // W23: like the real API, empty cells at row ends and empty rows at the sheet end are dropped.
      if (start <= 1) return response({ values: asReturned(rows) });
      return response({ values: asReturned(rows.slice(start - 1)) });
    }

    if (method === 'POST') {
      if (failBeforeAppend === sheetName) {
        failBeforeAppend = null;
        return response({}, 500);
      }
      if (mismatchAfterAppend === sheetName) {
        mismatchAfterAppend = null;
        // Deliberately don't persist the requested row: the API's verification
        // must detect that the append did not match the request.
        return response({ updates: { updatedRows: body.values.length } });
      }
      data[sheetName].push(...body.values.map((row) => [...row]));
      if (loseAppendResponseAfterWrite === sheetName) {
        loseAppendResponseAfterWrite = null;
        return response({}, 500);
      }
      return response({ updates: { updatedRows: body.values.length } });
    }

    if (method === 'PUT') {
      if (sheetName !== 'ImportLog') return response({}, 400);
      if (failImportLogPut) { failImportLogPut = false; return response({}, 500); }
      const rowNumber = Number(range.match(/A(\d+)/)?.[1] ?? 2);
      data[sheetName][rowNumber - 1] = [...body.values[0]];
      if (loseImportLogPutResponse) {
        loseImportLogPutResponse = false;
        return response({}, 500);
      }
      return response({ updatedRows: 1 });
    }
    return response({}, 405);
  };
  const api = createSheetsApi({ spreadsheetId: 'integration-sheet', getAccessToken, fetchImpl, timeoutMs: 500 });
  return { api, data, calls, countBySheet };
}

test('real createSheetsApi integration: Processing is persisted before Transactions', async () => {
  const server = sheetsServer();
  const preview = await makePreview('IMP-ORDER-API');
  await commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const appendOrder = server.calls.filter((call) => call.method === 'POST').map((call) => call.sheetName);
  assert.deepEqual(appendOrder, ['ImportLog', 'Transactions', 'ChangeLog']);
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
  assert.equal(server.data.ImportLog[1][SHEET_SCHEMAS.ImportLog.indexOf('ImportStatus')], 'Completed');
});

test('real createSheetsApi integration: failure after Transactions leaves visible Processing; fresh preview resumes without duplicates', async () => {
  const server = sheetsServer({ failBeforeAppend: 'ChangeLog' });
  const preview = await makePreview('IMP-RECOVER-API');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'CONFLICT');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
  const statusIndex = SHEET_SCHEMAS.ImportLog.indexOf('ImportStatus');
  assert.equal(server.data.ImportLog[1][statusIndex], 'Processing');

  const freshPreview = structuredClone(preview);
  delete freshPreview.commitState;
  const result = await commitImport({ sheetsApi: server.api, preview: freshPreview, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ChangeLog'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('real createSheetsApi integration: append reached Sheets but response was lost; commit reconciles by stable ID', async () => {
  const server = sheetsServer({ loseAppendResponseAfterWrite: 'Transactions' });
  const preview = await makePreview('IMP-LOST-APPEND');
  const result = await commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('real createSheetsApi integration: WRITE_RESULT_CONFLICT maps to CONFLICT, never FAILED', async () => {
  const server = sheetsServer({ failBeforeAppend: 'Transactions' });
  const preview = await makePreview('IMP-WRITE-CONFLICT');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'CONFLICT');
  assert.equal(server.countBySheet('Transactions'), 0);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('real createSheetsApi integration: verification read failure maps to UNKNOWN, not an automatic retry', async () => {
  const server = sheetsServer({ failBeforeAppend: 'Transactions', failAfterAppendRead: 'Transactions' });
  const preview = await makePreview('IMP-VERIFY-UNKNOWN');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'UNKNOWN');
  assert.equal(server.calls.filter((call) => call.method === 'POST' && call.sheetName === 'Transactions').length, 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('real createSheetsApi integration: final ImportLog failure can be resumed without duplicate appends', async () => {
  const server = sheetsServer({ failImportLogPut: true });
  const preview = await makePreview('IMP-FINAL-STATUS-FAIL');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'CONFLICT');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
  const statusIndex = SHEET_SCHEMAS.ImportLog.indexOf('ImportStatus');
  assert.equal(server.data.ImportLog[1][statusIndex], 'Processing');
  const freshPreview = structuredClone(preview);
  delete freshPreview.commitState;
  const result = await commitImport({ sheetsApi: server.api, preview: freshPreview, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ChangeLog'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('commitImport rejects invalid now and missing updateImportLogStatus before any read', async () => {
  let reads = 0;
  const api = { async readSheet() { reads += 1; }, async appendRowsBatch() {}, };
  const preview = await makePreview('IMP-INPUT-VALIDATION');
  await assert.rejects(commitImport({ sheetsApi: { ...api, async updateImportLogStatus() {} }, preview, fileInfo, now: () => new Date() }), (error) => error.code === 'INVALID_NOW');
  await assert.rejects(commitImport({ sheetsApi: api, preview, fileInfo, now: new Date() }), (error) => error.code === 'INVALID_SHEETS_API');
  assert.equal(reads, 0);
});

test('read failure before any write maps to FAILED, not UNKNOWN', async () => {
  const server = sheetsServer({ failFirstRead: true });
  const preview = await makePreview('IMP-READ-FAIL');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date() }), (error) => error.code === 'FAILED');
  assert.equal(server.calls.filter((call) => call.method === 'POST' || call.method === 'PUT').length, 0);
});

test('real createSheetsApi integration: successful POST with mismatched verification maps to CONFLICT', async () => {
  const server = sheetsServer({ mismatchAfterAppend: 'Transactions' });
  const preview = await makePreview('IMP-APPEND-MISMATCH');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'CONFLICT');
  assert.equal(server.countBySheet('Transactions'), 0);
  assert.equal(server.countBySheet('ImportLog'), 1);
});

test('real createSheetsApi integration: final status PUT reached Sheets but verification read failed; no duplicate writes on retry', async () => {
  const server = sheetsServer({ failImportLogVerifyRead: true });
  const preview = await makePreview('IMP-FINAL-VERIFY-UNKNOWN');
  await assert.rejects(commitImport({ sheetsApi: server.api, preview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.code === 'UNKNOWN');
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.countBySheet('ImportLog'), 1);
  const writesBeforeRetry = server.calls.filter((call) => call.method === 'POST').length;
  const freshPreview = structuredClone(preview);
  delete freshPreview.commitState;
  const result = await commitImport({ sheetsApi: server.api, preview: freshPreview, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.alreadyCompleted, true);
  assert.equal(server.countBySheet('Transactions'), 1);
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, writesBeforeRetry);
});

test('W20: текст в типизированной ячейке Transactions — BLOCKED без записи; лист, строка и колонка в ошибке, значения нет', async () => {
  const server = sheetsServer();
  const headers = SHEET_SCHEMAS.Transactions;
  const bad = headers.map((h) => (h === 'Amount' ? 'СЛОВО-ИЗ-ЯЧЕЙКИ' : ''));
  server.data.Transactions.push(bad);
  await assert.rejects(
    commitImport({ sheetsApi: server.api, preview: await makePreview('IMP-BADCELL'), fileInfo, now: new Date('2026-12-11T10:00:00Z') }),
    (error) => error.code === 'BLOCKED' && error.recoverable === false && error.sheetName === 'Transactions' &&
      error.rowNumber === 2 && error.column === 'Amount' && error.cause?.code === 'INVALID_SHEET_VALUE' &&
      !JSON.stringify({ s: error.sheetName, r: error.rowNumber, c: error.column }).includes('СЛОВО'),
  );
  assert.equal(server.countBySheet('ImportLog'), 0, 'ничего не записано');
});
