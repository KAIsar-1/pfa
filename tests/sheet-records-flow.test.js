// Сквозная проверка: prepareImport -> confirmDrafts -> sheet-records -> appendRowsBatch
// (поддельный fetchImpl) -> readSheet -> fromTransactionRows -> findDuplicates.
// Данные выдуманные. Тесты с { todo } описывают найденные дефекты: они выполняются и
// показывают падение, но не краснят общий прогон, пока дефект не исправлен.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { cellValue } from './fake-sheets.js';
import { prepareImport, confirmDrafts } from '../js/import-queue.js';
import { findDuplicates } from '../js/duplicate-check.js';
import {
  toTransactionRows, toImportDuplicateRows, toImportLogRow, fromTransactionRows,
} from '../js/sheet-records.js';

function fakeSheets() {
  const grids = Object.fromEntries(Object.entries(SHEET_SCHEMAS).map(([n, h]) => [n, [[...h]]]));
  const names = Object.keys(SHEET_SCHEMAS);
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).includes('?fields=spreadsheetId')) {
      return { ok: true, status: 200, json: async () => ({ sheets: names.map((title, index) => ({ properties: { sheetId: index + 1, title, index } })) }) };
    }
    if (String(url).endsWith(':batchUpdate')) {
      for (const { appendCells } of JSON.parse(opts.body).requests) grids[names[appendCells.sheetId - 1]].push(...appendCells.rows.map((row) => row.values.map(cellValue)));
      return { ok: true, status: 200, json: async () => ({ replies: [{}] }) };
    }
    const sheet = decodeURIComponent(url).match(/values\/'?([A-Za-z]+)'?!/)[1];
    if ((opts.method ?? 'GET') === 'GET') {
      return { ok: true, status: 200, json: async () => ({ values: structuredClone(grids[sheet]) }) };
    }
    const { values } = JSON.parse(opts.body);
    grids[sheet].push(...values);
    return { ok: true, status: 200, json: async () => ({ updates: { updatedRows: values.length } }) };
  };
  const api = createSheetsApi({ spreadsheetId: 'fake', getAccessToken: async () => 'token', fetchImpl });
  return { grids, api };
}

const parsed = [
  { bank: 'Kaspi', accountId: 'KZ00TEST0001', date: '01.12.2026', time: null, amount: '1 500,50', currency: 'KZT', direction: 'Debit', type: 'Expense', description: 'Покупка Магазин №5', sourceTransactionId: 'S1' },
  { bank: 'Kaspi', accountId: 'KZ00TEST0001', date: '02.12.2026', time: '09:05', amount: '20000', currency: 'KZT', direction: 'Credit', type: 'Income', description: 'Пополнение', sourceTransactionId: null },
  { bank: 'Kaspi', accountId: 'KZ00TEST0001', date: '03.12.2026', time: null, amount: '300', currency: 'KZT', direction: 'Debit', type: 'Expense', description: '', sourceTransactionId: null },
];
const expected = { totalDebit: '1 800,50', totalCredit: '20000', openingBalance: '1000', closingBalance: '19199,50', periodStart: '2026-12-01', periodEnd: '2026-12-31' };
const now = new Date('2026-12-09T10:00:00Z');
const counter = (start) => { let n = start; return () => `id-${++n}`; };

async function firstImport() {
  const prepared = await prepareImport(parsed, { importId: 'imp-1', expected, now, idFactory: counter(0) });
  const confirmed = confirmDrafts(prepared, { now });
  const sheets = fakeSheets();
  await sheets.api.appendRowsBatch('Transactions', toTransactionRows(confirmed.transactions));
  return { prepared, confirmed, ...sheets };
}

test('flow: подтверждённые операции доходят до листа и читаются обратно без потерь ключевых полей', async () => {
  const { confirmed, api } = await firstImport();
  const read = await api.readSheet('Transactions');
  const back = fromTransactionRows(read.rows.map((r) => r.values));
  assert.equal(back.length, 3);
  for (const [i, tx] of confirmed.transactions.entries()) {
    for (const key of ['transactionId', 'date', 'bank', 'accountId', 'amountMinor', 'currency', 'direction', 'type', 'fingerprint', 'importId', 'status', 'createdAt']) {
      assert.equal(back[i][key], tx[key], key);
    }
  }
  assert.equal(back[0].amountMinor, 150050);
});

test('flow: повторный импорт тех же операций находит все дубликаты и ничего не подтверждает', async () => {
  const { api } = await firstImport();
  const existing = fromTransactionRows((await api.readSheet('Transactions')).rows.map((r) => r.values));
  const prepared2 = await prepareImport(parsed, { importId: 'imp-2', expected, now, idFactory: counter(100), existing });
  assert.deepEqual(prepared2.duplicates.map((d) => d.matchMethod), ['Fingerprint', 'Fingerprint', 'Fingerprint']);
  const confirmed2 = confirmDrafts(prepared2, { now, existing });
  assert.equal(confirmed2.transactions.length, 0);
  assert.equal(confirmed2.log.duplicateCount, 3);
  // дубликаты записываются в ImportDuplicates, JSON в MatchDetails читается
  await api.appendRowsBatch('ImportDuplicates', toImportDuplicateRows(prepared2.duplicates));
  const dupRows = (await api.readSheet('ImportDuplicates')).rows;
  assert.equal(dupRows.length, 3);
  assert.deepEqual(JSON.parse(dupRows[0].values.MatchDetails), { matched: ['fingerprint'] });
});

test('flow: readSheet().rows нельзя передавать в fromTransactionRows напрямую (нужен .values)', async () => {
  const { api } = await firstImport();
  const read = await api.readSheet('Transactions');
  const wrong = fromTransactionRows(read.rows);
  // Документирует тихую потерю данных: ошибки нет, все поля null.
  assert.ok(wrong.every((r) => r.transactionId === null && r.amountMinor === null && r.normalizedDescription === '')); 
});

test('ImportLog из реальных prepareImport+confirmDrafts: TotalDebit/TotalCredit/BalanceMismatch заполнены', async () => {
  const { prepared, confirmed } = await firstImport();
  const row = toImportLogRow({ prepared, confirmed });
  assert.equal(row.TotalDebit, prepared.report.totals.debit);       // 180050
  assert.equal(row.TotalCredit, prepared.report.totals.credit);     // 2000000
  assert.equal(row.BalanceMismatch, prepared.report.totals.balanceMismatch); // 0
});

test('ImportLog: счётчики и идентификаторы, выводимые из prepared, заполнены', async () => {
  const { prepared, confirmed } = await firstImport();
  const row = toImportLogRow({ prepared, confirmed });
  assert.equal(row.RecognizedTransactionCount, 3);
  assert.equal(row.UnrecognizedRowCount, 0);
  assert.equal(row.Bank, 'Kaspi');
  assert.equal(row.AccountID, 'KZ00TEST0001');
});

test('ImportLog: корректно записывается через appendRowsBatch, если метаданные уже в тиынах', async () => {
  const { prepared, confirmed, api } = await firstImport();
  prepared.report.totals.balanceMismatch = -500;
  const row = toImportLogRow({
    prepared, confirmed,
    metadata: { bank: 'Kaspi', totalDebit: 180050, totalCredit: 2000000, createdAt: now.toISOString() },
  });
  await api.appendRowsBatch('ImportLog', [row]);
  const back = (await api.readSheet('ImportLog')).rows[0].values;
  assert.equal(back.TotalDebit, 180050);
  assert.equal(back.BalanceMismatch, -500); // отрицательное значение маппер пропускает
});

test('ImportLog: строки с суммами в формате выписки ("1 800,50") отвергаются на границе API', async () => {
  const { prepared, confirmed, api } = await firstImport();
  const row = toImportLogRow({ totalDebit: '1 800,50' });
  await assert.rejects(api.appendRowsBatch('ImportLog', [row]), (e) => e.code === 'INVALID_ROW');
});

test('повторный импорт с пустым описанием: findDuplicates не падает на строках из листа', async () => {
  const { prepared, api } = await firstImport();
  const existing = fromTransactionRows((await api.readSheet('Transactions')).rows.map((r) => r.values));
  // та же операция, но другое время -> другой fingerprint, совпадает только составной ключ
  const draft = { ...prepared.drafts[2], draftId: 'x', fingerprint: 'other', time: '10:00:00' };
  assert.doesNotThrow(() => findDuplicates([draft], existing));
});

test('если все операции — дубликаты, пустые пакеты нужно отфильтровать до appendRowsBatch', async () => {
  const { api } = await firstImport();
  await assert.rejects(api.appendRowsBatch('Transactions', toTransactionRows([])), (e) => e.code === 'EMPTY_BATCH');
});
