// Тесты js/sheets-link.js: связка «сессия Google -> клиент Sheets» для разделов каркаса (задача К1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSheetsLink } from '../js/sheets-link.js';
import { SHEET_SCHEMAS } from '../js/sheets-api.js';
import { SPREADSHEET_ID, SECRET_SERVER_TEXT, createFakeSheets, readyGrids } from './fake-sheets.js';
import { buildPreviewFromParsed } from '../ui/import-page.js';

const CONFIG_OK = { SPREADSHEET_ID };
const fakeAuth = (token = 'tok-1') => ({ token, getAccessToken() { return this.token; } });

/** Подставной клиент: запоминает, с чем его создали, и считает обращения к readSheet. */
function stubFactory() {
  const created = [];
  const reads = [];
  const createApi = (deps) => {
    const api = { deps, readSheet: async (name) => { reads.push(name); return { rows: [{ rowNumber: 2, values: { TransactionID: 'a' } }] }; } };
    created.push(api);
    return api;
  };
  return { created, reads, createApi };
}

test('связка создаётся без обращений: клиент не строится, пока он не нужен', () => {
  const stub = stubFactory();
  createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: stub.createApi });
  assert.equal(stub.created.length, 0);
});

test('getApi: один клиент на все разделы, с ID таблицы из конфигурации и fetch из зависимостей', () => {
  const stub = stubFactory();
  const fetchImpl = () => {};
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl, createApi: stub.createApi });
  const first = link.getApi();
  assert.equal(link.getApi(), first);
  assert.equal(stub.created.length, 1);
  assert.equal(first.deps.spreadsheetId, SPREADSHEET_ID);
  assert.equal(first.deps.fetchImpl, fetchImpl);
});

test('токен не копируется: клиент спрашивает его у auth при каждом обращении', async () => {
  const stub = stubFactory();
  const auth = fakeAuth('tok-1');
  const link = createSheetsLink({ auth, config: CONFIG_OK, fetchImpl: () => {}, createApi: stub.createApi });
  const { getAccessToken } = link.getApi().deps;
  assert.equal(await getAccessToken(), 'tok-1');
  auth.token = 'tok-2'; // повторный вход
  assert.equal(await getAccessToken(), 'tok-2');
  auth.token = null; // выход
  assert.equal(await getAccessToken(), null);
});

test('loadTransactions = readSheet(\'Transactions\') и возвращает его результат как есть', async () => {
  const stub = stubFactory();
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: stub.createApi });
  const result = await link.loadTransactions();
  assert.deepEqual(stub.reads, ['Transactions']);
  assert.deepEqual(result, { rows: [{ rowNumber: 2, values: { TransactionID: 'a' } }] });
});

test('нет ID таблицы: loadTransactions отклоняется (не бросает синхронно), getApi бросает TypeError', async () => {
  for (const config of [{}, { SPREADSHEET_ID: '' }, { SPREADSHEET_ID: '   ' }, null]) {
    const link = createSheetsLink({ auth: fakeAuth(), config, fetchImpl: () => {}, createApi: () => { throw new Error('не должен вызываться'); } });
    assert.throws(() => link.getApi(), TypeError);
    const pending = link.loadTransactions();
    assert.ok(pending instanceof Promise);
    await assert.rejects(pending, TypeError);
  }
});

test('auth без getAccessToken: связка создаётся, getApi бросает TypeError', () => {
  const link = createSheetsLink({ auth: {}, config: CONFIG_OK, fetchImpl: () => {}, createApi: () => ({}) });
  assert.throws(() => link.getApi(), TypeError);
  assert.throws(() => createSheetsLink({ config: CONFIG_OK }), TypeError, 'auth обязателен');
});

test('commitImport: null отключает запись: onConfirm не определён, кнопка подтверждения не включится', () => {
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: () => ({}), commitImport: null });
  assert.equal(link.onConfirm, undefined);
  for (const bad of [null, 'x', {}]) {
    assert.equal(createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, commitImport: bad }).onConfirm, undefined);
  }
});

test('по умолчанию onConfirm задан (commitImport из js/import-commit.js)', () => {
  for (const link of [
    createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK }),
    createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, commitImport: undefined }),
  ]) {
    assert.equal(typeof link.onConfirm, 'function');
  }
});

/** Подставной клиент с записью: листы в памяти, журнал вызовов по порядку. */
function memoryApiFactory({ failRead = null } = {}) {
  const calls = [];
  const data = Object.fromEntries(Object.keys(SHEET_SCHEMAS).map((name) => [name, []]));
  const createApi = () => ({
    async readSheet(name) {
      calls.push(['read', name]);
      if (failRead) throw Object.assign(new Error(SECRET_SERVER_TEXT), { code: failRead });
      return { sheetName: name, rows: data[name].map((values, index) => ({ rowNumber: index + 2, values: structuredClone(values) })) };
    },
    async appendRowsBatch(name, rows) {
      calls.push(['append', name]);
      data[name].push(...structuredClone(rows));
      return { ok: true, appendedRows: rows.length };
    },
    async updateImportLogStatus(importId, changes) {
      calls.push(['update', 'ImportLog']);
      const row = data.ImportLog.find((item) => item.ImportID === importId);
      Object.assign(row, structuredClone(changes));
      return { ok: true, updated: structuredClone(row) };
    },
  });
  return { calls, data, createApi };
}

const PARSED_ROW = {
  bank: 'Kaspi', accountId: 'ACC-TEST-1', date: '2026-12-01', time: '10:00:00',
  amount: '100,00', currency: 'KZT', direction: 'Debit', type: 'Expense',
  description: 'Покупка Тестовый магазин', sourceTransactionId: null,
};
const PARSED_INFO = {
  accountNumber: 'ACC-TEST-1', periodStart: '2026-12-01', periodEnd: '2026-12-31',
  totalDebit: '100,00', totalCredit: '0,00', openingBalance: '1000,00', closingBalance: '900,00',
};
const testPreview = (importId) => buildPreviewFromParsed({ parsed: [PARSED_ROW], expected: {}, info: PARSED_INFO, unmapped: [], warnings: [] }, { importId });

test('по умолчанию запись идёт через настоящий commitImport: сначала чтение, до него ни одной записи', async () => {
  const mem = memoryApiFactory();
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: mem.createApi });
  const result = await link.onConfirm({ preview: await testPreview('imp-link-1'), fileInfo: { name: 'a.pdf', size: 10, hash: 'f'.repeat(64) } });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'imp-link-1');
  assert.equal(result.importedCount, 1);
  assert.deepEqual(mem.calls[0], ['read', 'Transactions'], 'первым идёт чтение');
  const firstWrite = mem.calls.findIndex(([kind]) => kind !== 'read');
  assert.ok(firstWrite > 0, 'запись есть и идёт после чтения');
  assert.ok(mem.calls.slice(0, firstWrite).every(([kind]) => kind === 'read'));
  assert.equal(mem.data.Transactions.length, 1);
  assert.equal(mem.data.ImportLog[0].ImportStatus, 'Completed');
});

test('AUTH_REQUIRED при первом чтении: ошибка с code SESSION, ничего не записано, текст сервера не виден', async () => {
  const mem = memoryApiFactory({ failRead: 'AUTH_REQUIRED' });
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: mem.createApi });
  await assert.rejects(link.onConfirm({ preview: await testPreview('imp-link-auth'), fileInfo: { name: 'a.pdf', size: 10, hash: 'f'.repeat(64) } }), (error) => error.code === 'SESSION' && error.recoverable === true);
  assert.deepEqual(mem.calls, [['read', 'Transactions']]);
});

test('onConfirm ничего не пишет в console ни при успехе, ни при ошибке', async () => {
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const original = Object.fromEntries(methods.map((name) => [name, console[name]]));
  const used = [];
  for (const name of methods) console[name] = (...args) => { used.push(name); };
  try {
    const ok = memoryApiFactory();
    await createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: ok.createApi })
      .onConfirm({ preview: await testPreview('imp-link-console-ok'), fileInfo: { name: 'a.pdf', size: 10, hash: 'e'.repeat(64) } });
    const bad = memoryApiFactory({ failRead: 'AUTH_REQUIRED' });
    await createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: bad.createApi })
      .onConfirm({ preview: await testPreview('imp-link-console-bad'), fileInfo: { name: 'a.pdf', size: 10, hash: 'e'.repeat(64) } })
      .catch(() => {});
  } finally {
    for (const name of methods) console[name] = original[name];
  }
  assert.deepEqual(used, []);
});

test('настоящий клиент Sheets: ответ 401 приходит как SESSION, без записей и без текста сервера в сообщении', async () => {
  const server = createFakeSheets({ titles: Object.keys(readyGrids()), grids: readyGrids() });
  server.fail('valuesGet', { status: 401 });
  const link = createSheetsLink({ auth: fakeAuth('tok-401'), config: CONFIG_OK, fetchImpl: server.fetchImpl });
  await assert.rejects(link.onConfirm({ preview: await testPreview('imp-link-401'), fileInfo: { name: 'a.pdf', size: 10, hash: 'f'.repeat(64) } }), (error) => {
    assert.equal(error.code, 'SESSION');
    assert.ok(!String(error.message).includes(SECRET_SERVER_TEXT));
    return true;
  });
  assert.equal(server.writes().length, 0);
});

test('с commitImport: onConfirm передаёт ровно { sheetsApi, preview, fileInfo, now } и возвращает его результат', async () => {
  const stub = stubFactory();
  const calls = [];
  const outcome = { importStatus: 'Completed', importedCount: 3, duplicateCount: 1 };
  const clock = new Date(2026, 11, 9, 12, 0, 0);
  const link = createSheetsLink({
    auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: stub.createApi, now: () => clock,
    commitImport: async (args) => { calls.push(args); return outcome; },
  });
  const preview = { drafts: [] };
  const fileInfo = { name: 'a.pdf', size: 10, hash: 'h' };
  assert.equal(await link.onConfirm({ preview, fileInfo }), outcome);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['fileInfo', 'now', 'preview', 'sheetsApi']);
  assert.equal(calls[0].sheetsApi, link.getApi(), 'запись идёт через тот же клиент, что и чтение');
  assert.equal(calls[0].preview, preview);
  assert.equal(calls[0].fileInfo, fileInfo);
  assert.ok(calls[0].now instanceof Date);
  assert.equal(calls[0].now.getTime(), clock.getTime());
  assert.equal(stub.created.length, 1);
});

test('ошибки commitImport проходят как есть: код (SESSION, PARTIAL, …) доходит до раздела «Импорт»', async () => {
  for (const code of ['SESSION', 'PARTIAL', 'UNKNOWN', 'CONFLICT', 'BLOCKED', 'FAILED']) {
    const link = createSheetsLink({
      auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: () => ({}),
      commitImport: async () => { throw Object.assign(new Error('x'), { code }); },
    });
    await assert.rejects(link.onConfirm({ preview: {}, fileInfo: {} }), (error) => error.code === code);
  }
});

test('commitImport не вызывается, пока не нажато подтверждение (создание связки и чтение его не запускают)', async () => {
  let called = 0;
  const stub = stubFactory();
  const link = createSheetsLink({ auth: fakeAuth(), config: CONFIG_OK, fetchImpl: () => {}, createApi: stub.createApi, commitImport: async () => { called += 1; return {}; } });
  link.getApi();
  await link.loadTransactions();
  assert.equal(called, 0);
});

test('настоящий клиент поверх имитации таблицы: чтение Transactions идёт GET-запросами с токеном и только в нужную таблицу', async () => {
  const row = Object.fromEntries(SHEET_SCHEMAS.Transactions.map((name) => [name, '']));
  Object.assign(row, {
    TransactionID: 'tx-1', Date: '2026-12-01', Time: '10:15:00', Bank: 'Kaspi', AccountID: 'acc-1', Description: 'Тестовая покупка',
    NormalizedDescription: 'тестовая покупка', Amount: 125000, Currency: 'KZT', Direction: 'Debit', Type: 'Expense', Status: 'Confirmed',
    Fingerprint: 'fp-1', ImportID: 'imp-1', CreatedAt: '2026-12-01T10:20:00.000Z', UpdatedAt: '2026-12-01T10:20:00.000Z',
  });
  const server = createFakeSheets({ titles: ['Transactions'], grids: { Transactions: [[...SHEET_SCHEMAS.Transactions], SHEET_SCHEMAS.Transactions.map((name) => row[name])] } });
  const link = createSheetsLink({ auth: fakeAuth('tok-real'), config: CONFIG_OK, fetchImpl: server.fetchImpl });
  const result = await link.loadTransactions();
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].rowNumber, 2);
  assert.equal(result.rows[0].values.Description, 'Тестовая покупка');
  assert.equal(result.rows[0].values.Amount, 125000);
  assert.ok(server.log.length > 0);
  assert.equal(server.writes().length, 0, 'чтение ничего не пишет');
  assert.ok(server.log.every((entry) => entry.authorization === 'Bearer tok-real'));
  assert.ok(server.log.every((entry) => entry.url.includes(`/spreadsheets/${SPREADSHEET_ID}`)));
});

test('по умолчанию берётся fetch браузера', async () => {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return { ok: true, status: 200, async json() { return { values: [[...SHEET_SCHEMAS.Transactions]] }; } };
  };
  try {
    const link = createSheetsLink({ auth: fakeAuth('tok-x'), config: { SPREADSHEET_ID: 'cfg-id' } });
    const result = await link.loadTransactions();
    assert.deepEqual(result.rows, []);
    assert.ok(seen.length >= 1);
    assert.ok(seen.every(({ url }) => url.includes('/spreadsheets/cfg-id')));
    assert.ok(seen.every(({ init }) => init.headers.Authorization === 'Bearer tok-x'));
  } finally {
    globalThis.fetch = original;
  }
});

test('исходник sheets-link.js: нет хранилищ, console и записи токена; токен читается только через auth.getAccessToken()', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../js/sheets-link.js', import.meta.url)), 'utf8');
  for (const forbidden of [/localStorage/, /sessionStorage/, /indexedDB/i, /document\./, /\bconsole\./, /access_token/, /Bearer/, /innerHTML/]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
  const code = source.split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, '')).join('\n');
  assert.equal((code.match(/auth\.getAccessToken\(\)/g) ?? []).length, 1, 'одно место чтения токена');
  assert.doesNotMatch(code, /=\s*auth\.getAccessToken/, 'токен не сохраняется в переменную');
});
