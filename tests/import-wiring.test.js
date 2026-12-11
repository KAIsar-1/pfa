// К2: связка «раздел Импорт -> sheets-link -> commitImport». Данные выдуманные.
// Проверяет, что Bank, AccountID и FileHash доходят до commitImport непустыми,
// поэтому защита «тот же файл» (поиск в ImportLog по трём полям) включена.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsLink } from '../js/sheets-link.js';
import { commitImport } from '../js/import-commit.js';
import { buildPreviewFromParsed } from '../ui/import-page.js';
import { SHEET_SCHEMAS } from '../js/sheets-api.js';

// Форма строки как у адаптера парсера Kaspi Gold: bank 'Kaspi', accountId = info.accountNumber.
const ACCOUNT = 'ACC-WIRING-1';
const parsedRow = (overrides = {}) => ({
  bank: 'Kaspi', accountId: ACCOUNT, date: '2026-12-02', time: '09:30:00',
  amount: '250,00', currency: 'KZT', direction: 'Debit', type: 'Expense',
  description: 'Покупка Выдуманный магазин', sourceTransactionId: null, ...overrides,
});
const info = {
  accountNumber: ACCOUNT, periodStart: '2026-12-01', periodEnd: '2026-12-31',
  totalDebit: '500,00', totalCredit: '0,00', openingBalance: '2000,00', closingBalance: '1500,00',
};
const makePreview = (importId) => buildPreviewFromParsed(
  { parsed: [parsedRow(), parsedRow({ time: '11:45:00', amount: '250,00' })], expected: {}, info, unmapped: [], warnings: [] },
  { importId },
);

function memoryApi() {
  const data = Object.fromEntries(Object.keys(SHEET_SCHEMAS).map((name) => [name, []]));
  return {
    data,
    async readSheet(name) { return { sheetName: name, rows: data[name].map((values, index) => ({ rowNumber: index + 2, values: structuredClone(values) })) }; },
    async appendRowsBatch(name, rows) { data[name].push(...structuredClone(rows)); return { ok: true, appendedRows: rows.length }; },
    async updateImportLogStatus(importId, changes) {
      const row = data.ImportLog.find((item) => item.ImportID === importId);
      Object.assign(row, structuredClone(changes));
      return { ok: true, updated: structuredClone(row) };
    },
  };
}

// Как ui/import-section.js: currentFileInfo = { name, size, hash }, в onConfirm уходит копия.
const sectionFileInfo = (hash) => ({ name: 'vypiska.pdf', size: 4096, hash });

test('К2: Bank, AccountID и FileHash доходят до commitImport непустыми и попадают в ImportLog', async () => {
  const api = memoryApi();
  const seen = [];
  const link = createSheetsLink({
    auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID: 'sheet-id' }, fetchImpl: () => {},
    createApi: () => api,
    commitImport: (args) => { seen.push(args); return commitImport(args); },
  });
  const fileHash = 'c'.repeat(64);
  const preview = await makePreview('imp-wiring-1');
  const result = await link.onConfirm({ preview, fileInfo: { ...sectionFileInfo(fileHash) } });
  assert.equal(result.importStatus, 'Completed');

  // То, что получил commitImport: те же источники, из которых он строит Bank/AccountID/FileHash.
  const { preview: got, fileInfo } = seen[0];
  assert.equal(got.drafts[0].tx.bank, 'Kaspi');
  assert.equal(got.drafts[0].tx.accountId, ACCOUNT);
  assert.equal(got.info.accountNumber, ACCOUNT);
  assert.equal(fileInfo.hash, fileHash);

  // То, что записано: защита ищет именно эти три поля.
  assert.equal(api.data.ImportLog.length, 1);
  const log = api.data.ImportLog[0];
  for (const field of ['Bank', 'AccountID', 'FileHash']) {
    assert.ok(log[field] != null && String(log[field]).trim() !== '', `${field} не пустой`);
  }
  assert.equal(log.Bank, 'Kaspi');
  assert.equal(log.AccountID, ACCOUNT);
  assert.equal(log.FileHash, fileHash);
});

test('К2: повторная загрузка того же файла после перезагрузки страницы не пишет ничего (защита включена)', async () => {
  const api = memoryApi();
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID: 'sheet-id' }, fetchImpl: () => {}, createApi: () => api });
  const fileHash = 'd'.repeat(64);
  await link.onConfirm({ preview: await makePreview('imp-wiring-first'), fileInfo: sectionFileInfo(fileHash) });
  const before = JSON.stringify(api.data);

  // Новый preview: новый ImportID и новые DraftID, файл тот же.
  const again = await link.onConfirm({ preview: await makePreview('imp-wiring-second'), fileInfo: sectionFileInfo(fileHash) });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(again.importId, 'imp-wiring-first');
  assert.equal(JSON.stringify(api.data), before);
});

test('К2/W6: без хеша файла подтверждение отклоняется с BLOCKED и в таблицу ничего не пишется', async () => {
  // W6: защита «тот же файл» не выключается молча — commitImport отклоняет пустой hash до обращения к API.
  const api = memoryApi();
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID: 'sheet-id' }, fetchImpl: () => {}, createApi: () => api });
  await assert.rejects(
    link.onConfirm({ preview: await makePreview('imp-wiring-nohash-1'), fileInfo: sectionFileInfo('') }),
    (error) => error.code === 'BLOCKED' && error.recoverable === false,
  );
  assert.equal(api.data.ImportLog.length, 0);
  assert.equal(api.data.Transactions.length, 0);
});
