import test from 'node:test';
import assert from 'node:assert/strict';
import { SHEET_SCHEMAS } from '../js/sheets-api.js';
import { buildPreviewFromParsed } from '../ui/import-page.js';
import { commitImport as lockedCommitImport, RESUME_GRACE_MS, stableTransactionIds } from '../js/import-commit.js';

// W13: Node has navigator.locks. The tests below model separate browsers (W4/W5), so the browser lock is
// off by default here; W13 tests pass their own locks.
const commitImport = (options) => lockedCommitImport({ locks: null, ...options });

// W15: the TransactionID a draft of this preview gets when written under importId.
const txId = async (p, index, importId = p.importId) => (await stableTransactionIds(p.drafts, importId)).get(p.drafts[index].draftId);

function memorySheets() {
  const data = Object.fromEntries(Object.entries(SHEET_SCHEMAS).map(([name, headers]) => [name, []]));
  const writes = [];
  return {
    data, writes,
    async readSheet(name) {
      return { sheetName: name, rows: data[name].map((values, index) => ({ rowNumber: index + 2, values: structuredClone(values), rawValues: structuredClone(values) })) };
    },
    async appendRowsBatch(name, rows) {
      assert.ok(rows.length > 0, 'empty append must never be sent');
      writes.push({ name, rows: structuredClone(rows) });
      const key = SHEET_SCHEMAS[name][0];
      for (const row of rows) {
        if (data[name].some((old) => old[key] === row[key])) {
          const error = new Error('duplicate key'); error.code = 'DUPLICATE_KEY'; throw error;
        }
      }
      data[name].push(...structuredClone(rows));
      return { ok: true, appendedRows: rows.length };
    },
    async updateImportLogStatus(importId, changes) {
      const rows = data.ImportLog.filter((row) => row.ImportID === importId);
      if (rows.length !== 1) { const e = new Error('ImportID not unique'); e.code = 'DUPLICATE_KEY'; throw e; }
      if (rows[0].ImportStatus !== 'Processing') { const e = new Error('not Processing'); e.code = 'IMPORT_STATUS_CONFLICT'; throw e; }
      Object.assign(rows[0], structuredClone(changes));
      return { ok: true, updated: structuredClone(rows[0]) };
    },
  };
}

const row = (overrides = {}) => ({
  bank: 'Kaspi', accountId: 'ACC-1', date: '2026-12-01', time: '10:00:00',
  amount: '100,00', currency: 'KZT', direction: 'Debit', type: 'Expense',
  description: 'Покупка Магазин', sourceTransactionId: null, ...overrides,
});
const info = {
  periodStart: '2026-12-01', periodEnd: '2026-12-31', totalDebit: '200,00',
  totalCredit: '0,00', openingBalance: '1000,00', closingBalance: '800,00',
};
let sequence = 0;
const idFactory = () => `id-${++sequence}`;
async function preview(rows, importId) {
  return buildPreviewFromParsed({ parsed: rows, expected: {}, info, unmapped: [], warnings: [] }, { importId, idFactory });
}
const fileInfo = { name: 'test.pdf', size: 123, hash: 'a'.repeat(64) };

 test('повторы внутри одной выписки записываются все, если в таблице их ещё нет', async () => {
  const api = memorySheets();
  const p = await preview([row(), row()], 'imp-a');
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  assert.equal(result.importedCount, 2);
  assert.equal(result.duplicateCount, 0);
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ChangeLog.length, 2);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Completed');
  assert.equal(api.writes.find((x) => x.name === 'ImportLog').rows[0].ImportStatus, 'Processing');
  assert.deepEqual(api.writes.map((x) => x.name), ['ImportLog', 'Transactions', 'ChangeLog']);
});

test('повторный импорт той же выписки не добавляет ни одной операции', async () => {
  const api = memorySheets();
  const first = await preview([row(), row()], 'imp-first');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const second = await preview([row(), row()], 'imp-second');
  const writesBefore = structuredClone(api.writes);
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.alreadyCompleted, true);
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ImportDuplicates.length, 0);
  assert.equal(api.data.ImportLog.length, 1);
  assert.deepEqual(api.writes, writesBefore);
});

test('пересечение периодов: 2 существующие одинаковые операции против 3 новых — записывается одна', async () => {
  const api = memorySheets();
  const first = await preview([row(), row()], 'imp-two');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const overlap = await preview([row(), row(), row()], 'imp-three');
  const result = await commitImport({ sheetsApi: api, preview: overlap, fileInfo: { ...fileInfo, hash: 'b'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 2);
  assert.equal(api.data.Transactions.length, 3);
  assert.equal(api.data.ImportDuplicates.length, 2);
  assert.equal(api.data.Transactions.filter((tx) => tx.ImportID === 'imp-three').length, 1);
});

test('пустые пакеты не передаются в appendRowsBatch', async () => {
  const api = memorySheets();
  const p = await preview([], 'imp-empty');
  // W6: без операций банк и счёт не выводятся из preview — передаём их явно
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, bank: 'Kaspi', accountId: 'ACC-1' }, now: new Date('2026-12-09T10:00:00Z') });
  assert.equal(result.importedCount, 0);
  assert.equal(api.writes.length, 1); // only ImportLog Processing row; no empty Transactions/ChangeLog/ImportDuplicates append
  assert.equal(api.writes[0].name, 'ImportLog');
});

test('повторный вызов после завершения возвращает существующий итог без повторных записей', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-repeat-call');
  const first = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const writes = api.writes.length;
  const second = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(second.alreadyCompleted, true);
  assert.equal(second.importedCount, first.importedCount);
  assert.equal(api.writes.length, writes);
});

test('после частичного сбоя повтор продолжает без дублей даже при утрате локального commitState', async () => {
  const api = memorySheets();
  const p = await preview([row(), row()], 'imp-resume');
  const append = api.appendRowsBatch.bind(api);
  let failOnce = true;
  api.appendRowsBatch = async (name, rows) => {
    if (name === 'ChangeLog' && failOnce) {
      failOnce = false;
      const error = new Error('simulated network interruption');
      error.code = 'WRITE_RESULT_CONFLICT';
      throw error;
    }
    return append(name, rows);
  };
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.code === 'CONFLICT',
  );
  assert.equal(api.data.Transactions.length, 2);
  p.commitState = undefined; // simulate reload without local recovery state
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ChangeLog.length, 2);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Completed');
});

test('K1: Processing записан первым; после сбоя и потери commitState новый preview продолжает без вторых строк', async () => {
  const api = memorySheets();
  const originalPreview = await preview([row(), row()], 'imp-k1-recovery');
  const append = api.appendRowsBatch.bind(api);
  let failOnce = true;
  api.appendRowsBatch = async (name, rows) => {
    if (name === 'ChangeLog' && failOnce) {
      failOnce = false;
      const error = new Error('failure after Transactions');
      error.code = 'WRITE_RESULT_CONFLICT';
      throw error;
    }
    return append(name, rows);
  };

  await assert.rejects(
    commitImport({ sheetsApi: api, preview: originalPreview, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.code === 'CONFLICT',
  );
  assert.deepEqual(api.writes.map((item) => item.name), ['ImportLog', 'Transactions']);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
  assert.equal(api.data.Transactions.length, 2);

  const resumedPreview = structuredClone(originalPreview);
  delete resumedPreview.commitState;
  const result = await commitImport({ sheetsApi: api, preview: resumedPreview, fileInfo, now: new Date('2026-12-09T11:00:00Z') });

  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ChangeLog.length, 2);
  assert.equal(api.data.ImportDuplicates.length, 0);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Completed');
});

test('R-1: новый preview после сбоя до Transactions подхватывает Processing по Bank/AccountID/FileHash', async () => {
  const api = memorySheets();
  const first = await preview([row()], 'imp-r1-before-tx-old');
  const append = api.appendRowsBatch.bind(api);
  let failOnce = true;
  api.appendRowsBatch = async (name, rows) => {
    if (name === 'Transactions' && failOnce) {
      failOnce = false;
      const error = new Error('temporary network failure before Transactions');
      error.code = 'NETWORK_ERROR';
      throw error;
    }
    return append(name, rows);
  };
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.code === 'FAILED' && error.recoverable === true,
  );
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
  assert.equal(api.data.Transactions.length, 0);

  const second = await preview([row()], 'imp-r1-before-tx-new');
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 1);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportID, 'imp-r1-before-tx-old');
  assert.equal(api.data.Transactions.length, 1);
});

test('R-1: новый preview после сбоя после Transactions достраивает листы без повторной записи Transactions', async () => {
  const api = memorySheets();
  const first = await preview([row(), row()], 'imp-r1-after-tx-old');
  const append = api.appendRowsBatch.bind(api);
  let failOnce = true;
  api.appendRowsBatch = async (name, rows) => {
    if (name === 'ChangeLog' && failOnce) {
      failOnce = false;
      const error = new Error('temporary failure after Transactions');
      error.code = 'NETWORK_ERROR';
      throw error;
    }
    return append(name, rows);
  };
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.recoverable === true,
  );
  assert.equal(api.data.Transactions.length, 2);
  const transactionWritesBeforeResume = api.writes.filter((write) => write.name === 'Transactions').length;

  const second = await preview([row(), row()], 'imp-r1-after-tx-new');
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportID, 'imp-r1-after-tx-old');
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.writes.filter((write) => write.name === 'Transactions').length, transactionWritesBeforeResume);
  assert.equal(api.data.ChangeLog.length, 2);
  assert.equal(api.data.ImportDuplicates.length, 0);
});

test('R-1: Completed и CompletedWithWarnings при повторной загрузке не пишут ни в один лист', async () => {
  for (const [suffix, warning, expectedStatus] of [
    ['completed', false, 'Completed'],
    ['completed-warnings', true, 'CompletedWithWarnings'],
  ]) {
    const api = memorySheets();
    const first = await preview([row()], `imp-r1-${suffix}-old`);
    if (warning) first.warnings.push('Parser warning');
    const initial = await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
    assert.equal(initial.importStatus, expectedStatus);
    const writesBefore = structuredClone(api.writes);
    const second = await preview([row()], `imp-r1-${suffix}-new`);
    const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
    assert.equal(result.alreadyCompleted, true);
    assert.equal(result.importId, `imp-r1-${suffix}-old`);
    assert.equal(result.importStatus, expectedStatus);
    assert.deepEqual(api.writes, writesBefore);
    assert.equal(api.data.ImportLog.length, 1);
  }
});

test('R-1: Processing после записи ImportDuplicates восстанавливается с новым DraftID без повторной строки', async () => {
  const api = memorySheets();
  const external = await preview([row()], 'imp-r1-external');
  await commitImport({ sheetsApi: api, preview: external, fileInfo: { ...fileInfo, hash: '1'.repeat(64) }, now: new Date('2026-12-09T09:00:00Z') });

  const first = await preview([row(), row({ description: 'Другая покупка' })], 'imp-r1-duplicate-log-old');
  const originalUpdate = api.updateImportLogStatus.bind(api);
  let failOnce = true;
  api.updateImportLogStatus = async (...args) => {
    if (failOnce) {
      failOnce = false;
      const error = new Error('temporary failure after ImportDuplicates');
      error.code = 'NETWORK_ERROR';
      throw error;
    }
    return originalUpdate(...args);
  };
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: first, fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.recoverable === true,
  );
  assert.equal(api.data.ImportLog.at(-1).ImportStatus, 'Processing');
  assert.equal(api.data.ImportDuplicates.length, 1);
  const duplicateBefore = structuredClone(api.data.ImportDuplicates[0]);

  const second = await preview([row(), row({ description: 'Другая покупка' })], 'imp-r1-duplicate-log-new');
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(api.data.ImportLog.at(-1).ImportID, 'imp-r1-duplicate-log-old');
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.deepEqual(api.data.ImportDuplicates[0], duplicateBefore);
});

test('R-2: максимальное назначение выбирает второго кандидата для первого черновика', async () => {
  const api = memorySheets();
  const initial = await preview([
    row({ description: 'Покупка Магазин Альфа Бета', sourceTransactionId: 'SRC-A' }),
    row({ description: 'Покупка Магазин Альфа Гамма', sourceTransactionId: 'SRC-B' }),
  ], 'imp-r2-existing');
  await commitImport({ sheetsApi: api, preview: initial, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const existing = (await api.readSheet('Transactions')).rows.map(({ values }) => ({
    transactionId: values.TransactionID, importId: values.ImportID, fingerprint: values.Fingerprint,
    bank: values.Bank, accountId: values.AccountID, date: values.Date, amountMinor: values.Amount,
    currency: values.Currency, direction: values.Direction, sourceTransactionId: values.SourceTransactionID,
    normalizedDescription: values.NormalizedDescription,
  }));
  const second = await buildPreviewFromParsed({
    parsed: [
      row({ description: 'Покупка Магазин Альфа', sourceTransactionId: null }),
      row({ description: 'Покупка Магазин Альфа Бета', sourceTransactionId: 'SRC-A' }),
    ], expected: {}, info, unmapped: [], warnings: [],
  }, { importId: 'imp-r2-new', existing, idFactory });
  const firstDraftId = second.drafts[0].draftId;
  const secondDraftId = second.drafts[1].draftId;
  const firstCandidates = second.duplicates.filter((candidate) => candidate.draftId === firstDraftId);
  const secondCandidates = second.duplicates.filter((candidate) => candidate.draftId === secondDraftId);
  assert.equal(firstCandidates.length, 2);
  assert.equal(secondCandidates.length, 1);
  assert.equal(secondCandidates[0].existingTransactionId, firstCandidates[0].existingTransactionId);

  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo: { ...fileInfo, hash: '9'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  // W8: the exact match (Fingerprint, SRC-A) is excluded; the first draft keeps only a Composite
  // match to SRC-B, so it is written and logged as a possible duplicate. Each existing row is used once.
  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(api.data.ImportDuplicates.length, 2);
  assert.deepEqual(new Set(api.data.ImportDuplicates.map((item) => item.ExistingTransactionID)), new Set(existing.map((item) => item.transactionId)));
  const byDraft = new Map(api.data.ImportDuplicates.map((item) => [item.DraftID, item]));
  const firstTxId = await txId(second, 0);
  const secondTxId = await txId(second, 1);
  assert.equal(byDraft.get(secondTxId).MatchMethod, 'Fingerprint');
  assert.equal(byDraft.get(firstTxId).MatchMethod, 'Composite');
  assert.equal(byDraft.get(firstTxId).Decision, 'Pending');
  assert.ok(api.data.Transactions.some((item) => item.TransactionID === firstTxId));
  assert.equal(api.data.ImportLog.at(-1).ImportStatus, 'CompletedWithWarnings');
  assert.equal(api.data.ImportLog.at(-1).ImportedCount, 1);
  assert.equal(api.data.ImportLog.at(-1).DuplicateCount, 1);
});

test('R-3: неизвестный результат записи нельзя автоматически повторять', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-r3-unknown');
  api.appendRowsBatch = async () => {
    const error = new Error('unknown write outcome');
    error.code = 'APPEND_VERIFICATION_UNKNOWN';
    throw error;
  };
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() }),
    (error) => error.code === 'UNKNOWN' && error.recoverable === false,
  );
});

test('явное решение NotDuplicate разрешает записать совпавшую с таблицей операцию', async () => {
  const api = memorySheets();
  const first = await preview([row()], 'imp-existing');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const next = await buildPreviewFromParsed({ parsed: [row()], expected: {}, info, unmapped: [], warnings: [] }, {
    importId: 'imp-user-override', existing: (await api.readSheet('Transactions')).rows.map((item) => ({
      transactionId: item.values.TransactionID, importId: item.values.ImportID,
      fingerprint: item.values.Fingerprint, bank: item.values.Bank, accountId: item.values.AccountID,
      date: item.values.Date, amountMinor: item.values.Amount, currency: item.values.Currency,
      direction: item.values.Direction, sourceTransactionId: item.values.SourceTransactionID,
      normalizedDescription: item.values.NormalizedDescription,
    })), idFactory,
  });
  assert.equal(next.duplicates.length, 1);
  next.duplicates[0].decision = 'NotDuplicate';
  const result = await commitImport({ sheetsApi: api, preview: next, fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 0);
  assert.equal(api.data.Transactions.length, 2);
});

test('now строкой отклоняется типизированной ошибкой до чтений', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-now-string');
  await assert.rejects(commitImport({ sheetsApi: api, preview: p, fileInfo, now: '2026-12-09T10:00:00Z' }), (error) => error.code === 'INVALID_NOW');
  assert.equal(api.writes.length, 0);
});

test('невалидный Date отклоняется типизированной ошибкой до чтений', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-now-invalid');
  await assert.rejects(commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('invalid') }), (error) => error.code === 'INVALID_NOW');
  assert.equal(api.writes.length, 0);
});

test('два существующих ImportID останавливают commit до любой записи', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-duplicate-log');
  const logRow = () => Object.fromEntries(SHEET_SCHEMAS.ImportLog.map((field) => [field, '']));
  for (let index = 0; index < 2; index += 1) {
    const item = logRow(); item.ImportID = 'imp-duplicate-log'; item.ImportStatus = 'Processing';
    api.data.ImportLog.push(item);
  }
  await assert.rejects(commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() }), (error) => error.code === 'CONFLICT');
  assert.equal(api.writes.length, 0);
});

test('существующий ImportLog с не-Processing статусом останавливает commit до записи', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-wrong-status');
  const item = Object.fromEntries(SHEET_SCHEMAS.ImportLog.map((field) => [field, '']));
  item.ImportID = 'imp-wrong-status'; item.ImportStatus = 'Failed';
  api.data.ImportLog.push(item);
  await assert.rejects(commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() }), (error) => error.code === 'CONFLICT');
  assert.equal(api.writes.length, 0);
});

test('BLOCKED path does not create ImportLog or Transactions', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-blocked');
  p.report.canAutoComplete = false;
  await assert.rejects(commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() }), (error) => error.code === 'BLOCKED');
  assert.equal(api.writes.length, 0);
  assert.equal(api.data.ImportLog.length, 0);
  assert.equal(api.data.Transactions.length, 0);
});

test('черновик с ошибками валидации не попадает в Transactions', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-validation-errors');
  p.drafts[0].check.errors = ['INVALID_AMOUNT'];
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() });
  assert.equal(result.importedCount, 0);
  assert.equal(api.data.Transactions.length, 0);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'CompletedWithWarnings');
});

test('пустой normalizedDescription сохраняется через полный commitImport', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-empty-normalized');
  p.drafts[0].tx.normalizedDescription = '';
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date() });
  assert.equal(result.importedCount, 1);
  assert.equal(api.data.Transactions[0].NormalizedDescription, '');
});

test('NotDuplicate для одного кандидата не снимает другой Pending-кандидат той же операции', async () => {
  const api = memorySheets();
  const first = await preview([row(), row()], 'imp-multi-existing');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const existing = (await api.readSheet('Transactions')).rows.map(({ values }) => ({
    transactionId: values.TransactionID, importId: values.ImportID, fingerprint: values.Fingerprint,
    bank: values.Bank, accountId: values.AccountID, date: values.Date, amountMinor: values.Amount,
    currency: values.Currency, direction: values.Direction, sourceTransactionId: values.SourceTransactionID,
    normalizedDescription: values.NormalizedDescription,
  }));
  const p = await buildPreviewFromParsed({ parsed: [row()], expected: {}, info, unmapped: [], warnings: [] }, { importId: 'imp-multi-candidates', existing, idFactory });
  assert.equal(p.duplicates.length, 2);
  p.duplicates[0].decision = 'NotDuplicate';
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'd'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 0);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.importStatus, 'Completed');
  assert.equal(api.data.ImportLog.at(-1).ImportedCount, 0);
  assert.equal(api.data.ImportLog.at(-1).ImportStatus, 'Completed');
});

test('все NotDuplicate для нескольких кандидатов разрешают запись одной операции', async () => {
  const api = memorySheets();
  const first = await preview([row(), row()], 'imp-multi-all-existing');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  const existing = (await api.readSheet('Transactions')).rows.map(({ values }) => ({
    transactionId: values.TransactionID, importId: values.ImportID, fingerprint: values.Fingerprint,
    bank: values.Bank, accountId: values.AccountID, date: values.Date, amountMinor: values.Amount,
    currency: values.Currency, direction: values.Direction, sourceTransactionId: values.SourceTransactionID,
    normalizedDescription: values.NormalizedDescription,
  }));
  const p = await buildPreviewFromParsed({ parsed: [row()], expected: {}, info, unmapped: [], warnings: [] }, { importId: 'imp-multi-all', existing, idFactory });
  p.duplicates.forEach((candidate) => { candidate.decision = 'NotDuplicate'; });
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'e'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 0);
});

test('назначение совпадений не зависит от порядка двух одинаковых черновиков', async () => {
  const outcomes = [];
  for (const order of [[row(), row()], [row(), row()].reverse()]) {
    const api = memorySheets();
    const initial = await preview([row(), row()], 'imp-order-existing');
    await commitImport({ sheetsApi: api, preview: initial, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
    const p = await preview(order, 'imp-order-new');
    const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'f'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
    outcomes.push([result.importedCount, result.duplicateCount, api.data.Transactions.length]);
  }
  assert.deepEqual(outcomes, [[0, 2, 2], [0, 2, 2]]);
});

// W3: смещение строки ImportLog до записи итогового статуса.
function failStatusUpdateOnce(api, code) {
  const update = api.updateImportLogStatus.bind(api);
  let failOnce = true;
  api.updateImportLogStatus = async (importId, changes) => {
    if (failOnce) {
      failOnce = false;
      const error = new Error('internal sheets message');
      error.code = code;
      throw error;
    }
    return update(importId, changes);
  };
}

test('W3: IMPORT_LOG_ROW_MOVED_CONFLICT даёт CONFLICT с recoverable true, повторная загрузка того же файла завершает импорт', async () => {
  const api = memorySheets();
  failStatusUpdateOnce(api, 'IMPORT_LOG_ROW_MOVED_CONFLICT');
  const first = await preview([row(), row()], 'imp-w3-moved-old');
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.code === 'CONFLICT' && error.recoverable === true,
  );
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing', 'статус не записан');
  const transactionWrites = api.writes.filter((write) => write.name === 'Transactions').length;

  // Перезагрузка страницы: новый preview с новым ImportID, тот же файл.
  const second = await preview([row(), row()], 'imp-w3-moved-new');
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'imp-w3-moved-old');
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Completed');
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.writes.filter((write) => write.name === 'Transactions').length, transactionWrites, 'Transactions не пишутся второй раз');
});

test('W3: остальные CONFLICT при записи статуса остаются с recoverable false', async () => {
  for (const code of ['IMPORT_LOG_ROW_IDENTITY_CONFLICT', 'IMPORT_STATUS_CONFLICT', 'IMPORT_LOG_POST_WRITE_CONFLICT', 'WRITE_RESULT_CONFLICT', 'DUPLICATE_KEY', 'ROW_NOT_FOUND']) {
    const api = memorySheets();
    failStatusUpdateOnce(api, code);
    const p = await preview([row()], `imp-w3-${code}`);
    await assert.rejects(
      commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') }),
      (error) => error.code === 'CONFLICT' && error.recoverable === false,
      code,
    );
  }
});

test('W3: результат обычной записи содержит importId', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-w3-plain');
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'imp-w3-plain');
  assert.equal(result.alreadyCompleted, undefined);
});

test('W3: продолжение Processing возвращает прежний importId, а не ImportID нового preview', async () => {
  const api = memorySheets();
  const append = api.appendRowsBatch.bind(api);
  let failOnce = true;
  api.appendRowsBatch = async (name, rows) => {
    if (name === 'Transactions' && failOnce) {
      failOnce = false;
      const error = new Error('temporary failure'); error.code = 'NETWORK_ERROR'; throw error;
    }
    return append(name, rows);
  };
  const first = await preview([row()], 'imp-w3-resume-old');
  await assert.rejects(commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') }));
  const second = await preview([row()], 'imp-w3-resume-new');
  const result = await commitImport({ sheetsApi: api, preview: second, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'imp-w3-resume-old');
});

test('W3: alreadyCompleted содержит importId и при поиске по файлу, и по ImportID (другой хеш файла)', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'imp-w3-done');
  await commitImport({ sheetsApi: api, preview: p, fileInfo, now: new Date('2026-12-09T10:00:00Z') });

  const byFile = await commitImport({ sheetsApi: api, preview: await preview([row()], 'imp-w3-done-new'), fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(byFile.alreadyCompleted, true);
  assert.equal(byFile.importId, 'imp-w3-done');

  // W6: без хеша импорт отклоняется; поиск только по ImportID проверяем с другим хешем файла
  const otherHash = { ...fileInfo, hash: 'b'.repeat(64) };
  const byImportId = await commitImport({ sheetsApi: api, preview: p, fileInfo: otherHash, now: new Date('2026-12-09T12:00:00Z') });
  assert.equal(byImportId.alreadyCompleted, true);
  assert.equal(byImportId.importId, 'imp-w3-done');
});

// ---- W4: две вкладки и один файл ----

/** Вкладка поверх общей имитации таблицы: свои записи и точки остановки перед/после вызовов. */
function tabOf(api, { afterAppend = {}, beforeAppend = {} } = {}) {
  const writes = [];
  return {
    writes,
    readSheet: (name) => api.readSheet(name),
    async appendRowsBatch(name, rows) {
      if (beforeAppend[name]) await beforeAppend[name]();
      writes.push(name);
      const result = await api.appendRowsBatch(name, rows);
      if (afterAppend[name]) await afterAppend[name]();
      return result;
    },
    updateImportLogStatus: (importId, changes) => api.updateImportLogStatus(importId, changes),
  };
}

function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { open, wait: () => opened };
}

const W4_NOW = new Date('2026-12-10T10:00:00Z');

test('W4: обе вкладки прочитали журнал до регистрации — пишет только строка с меньшим rowNumber; вторая получает CONFLICT recoverable true и ничего не пишет', async () => {
  const api = memorySheets();
  const bothRegistered = gate();
  let registered = 0;
  // обе вкладки прочитали журнал (файла там ещё нет) и только потом регистрируются
  const beforeAppend = { ImportLog: async () => { registered += 1; if (registered === 2) bothRegistered.open(); await bothRegistered.wait(); } };
  const tabA = tabOf(api, { beforeAppend });
  const tabB = tabOf(api, { beforeAppend });
  const pa = await preview([row(), row({ amount: '50,00' })], 'w4-a');
  const pb = await preview([row(), row({ amount: '50,00' })], 'w4-b');
  const [ra, rb] = await Promise.allSettled([
    commitImport({ sheetsApi: tabA, preview: pa, fileInfo, now: W4_NOW }),
    commitImport({ sheetsApi: tabB, preview: pb, fileInfo, now: W4_NOW }),
  ]);
  // победитель — та вкладка, чья строка ImportLog оказалась выше (меньший rowNumber), какой бы она ни была
  const winnerId = api.data.ImportLog[0].ImportID;
  const [won, lost, lostTab, lostPreview] = winnerId === 'w4-a' ? [ra, rb, tabB, pb] : [rb, ra, tabA, pa];
  assert.equal(won.status, 'fulfilled');
  assert.equal(won.value.importId, winnerId);
  assert.equal(lost.status, 'rejected');
  assert.equal(lost.reason.code, 'CONFLICT');
  assert.equal(lost.reason.recoverable, true);
  assert.match(lost.reason.message, /другой вкладке или попытке.*Перезагрузите страницу и загрузите файл заново/);
  assert.deepEqual(lostTab.writes, ['ImportLog'], 'проигравшая вкладка записала только свою регистрацию');
  assert.equal(api.data.Transactions.length, 2, 'ровно один набор операций');
  assert.ok(api.data.Transactions.every((tx) => tx.ImportID === winnerId));
  assert.equal(api.data.ImportDuplicates.length, 0);
  assert.equal(lostPreview.commitState, undefined, 'кэш проигравшей попытки сброшен');

  // после перезагрузки: новый preview того же файла — уже импортирован, ни одной записи
  const before = api.writes.length;
  const again = await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w4-c'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(again.importId, winnerId);
  assert.equal(api.writes.length, before);
});

test('W4: вторая вкладка прочитала журнал раньше, а зарегистрировалась после завершения первой — проигрывает и ничего не пишет', async () => {
  const api = memorySheets();
  const aDone = gate();
  const tabB = tabOf(api, { beforeAppend: { ImportLog: () => aDone.wait() } });
  const pa = await preview([row()], 'w4-first');
  const pb = await preview([row()], 'w4-second');
  const pendingB = commitImport({ sheetsApi: tabB, preview: pb, fileInfo, now: W4_NOW });
  const ra = await commitImport({ sheetsApi: api, preview: pa, fileInfo, now: W4_NOW });
  assert.equal(ra.importStatus, 'Completed');
  aDone.open();
  await assert.rejects(pendingB, (error) => error.code === 'CONFLICT' && error.recoverable === true);
  assert.deepEqual(tabB.writes, ['ImportLog']);
  assert.equal(api.data.Transactions.length, 1);
  assert.equal(api.data.ImportLog.length, 2);
  const again = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-third'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
});

test('W4: победитель упал до Transactions, проигравший остался пустым Processing — повторная загрузка продолжает победителя без вечного CONFLICT', async () => {
  const api = memorySheets();
  const bothRegistered = gate();
  let registered = 0;
  // обе вкладки прочитали журнал (файла там ещё нет) и только потом регистрируются
  const beforeAppend = { ImportLog: async () => { registered += 1; if (registered === 2) bothRegistered.open(); await bothRegistered.wait(); } };
  const tabA = tabOf(api, { beforeAppend: { ...beforeAppend, Transactions: async () => { throw Object.assign(new Error('сеть'), { code: 'NETWORK_TIMEOUT_OR_ERROR' }); } } });
  // вкладка B дописывает свою строку после A: победителя определяет порядок строк, он не должен зависеть от скорости
  const tabB = tabOf(api, { beforeAppend: { ImportLog: async () => { await beforeAppend.ImportLog(); while (api.data.ImportLog.length === 0) await new Promise((resolve) => setImmediate(resolve)); } } });
  const [ra, rb] = await Promise.allSettled([
    commitImport({ sheetsApi: tabA, preview: await preview([row()], 'w4-crash'), fileInfo, now: W4_NOW }),
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w4-lose'), fileInfo, now: W4_NOW }),
  ]);
  assert.equal(ra.status, 'rejected');
  assert.equal(rb.reason.recoverable, true);
  assert.equal(api.data.Transactions.length, 0);
  assert.deepEqual(api.data.ImportLog.map((log) => log.ImportStatus), ['Processing', 'Processing']);

  // W5: чужую строку Processing продолжают только после порога RESUME_GRACE_MS
  const afterGrace = new Date(W4_NOW.getTime() + RESUME_GRACE_MS + 1000);
  const resumed = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-reload'), fileInfo, now: afterGrace });
  assert.equal(resumed.importId, 'w4-crash');
  assert.equal(resumed.importStatus, 'Completed');
  assert.equal(api.data.Transactions.length, 1);
  assert.ok(api.data.Transactions.every((tx) => tx.ImportID === 'w4-crash'));
  const again = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-reload-2'), fileInfo, now: afterGrace });
  assert.equal(again.alreadyCompleted, true);
});

test('W4: несколько строк одного файла с операциями или не-Processing у остальных — по-прежнему CONFLICT без повтора и без записи', async () => {
  // две строки, у обеих есть операции
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-x'), fileInfo, now: W4_NOW });
  const copy = structuredClone(api.data.ImportLog[0]);
  api.data.ImportLog.push({ ...copy, ImportID: 'w4-y', ImportStatus: 'Processing' });
  api.data.Transactions.push({ ...structuredClone(api.data.Transactions[0]), TransactionID: 'tx-y', ImportID: 'w4-y' });
  const before = api.writes.length;
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-z'), fileInfo, now: W4_NOW }),
    (error) => error.code === 'CONFLICT' && error.recoverable !== true,
  );
  assert.equal(api.writes.length, before);

  // вторая строка пустая, но не Processing
  const api2 = memorySheets();
  await commitImport({ sheetsApi: api2, preview: await preview([row()], 'w4-p'), fileInfo, now: W4_NOW });
  api2.data.ImportLog.push({ ...structuredClone(api2.data.ImportLog[0]), ImportID: 'w4-q', ImportStatus: 'Failed' });
  const before2 = api2.writes.length;
  await assert.rejects(
    commitImport({ sheetsApi: api2, preview: await preview([row()], 'w4-r'), fileInfo, now: W4_NOW }),
    (error) => error.code === 'CONFLICT' && error.recoverable !== true,
  );
  assert.equal(api2.writes.length, before2);
});

test('W4: проверка победителя после регистрации — ровно одно дополнительное чтение журнала', async () => {
  const api = memorySheets();
  let logReads = 0;
  const counting = { ...api, readSheet: (name) => { if (name === 'ImportLog') logReads += 1; return api.readSheet(name); } };
  const result = await commitImport({ sheetsApi: counting, preview: await preview([row()], 'w4-reads'), fileInfo, now: W4_NOW });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(logReads, 3, 'журнал до записи, проверка в ensureRows и проверка победителя');
});

test('W4: кандидат с наименьшим rowNumber не в Processing и не завершён, остальные пустые Processing — CONFLICT без записи', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-f'), fileInfo, now: W4_NOW });
  api.data.ImportLog[0].ImportStatus = 'Failed';
  api.data.Transactions.length = 0;
  api.data.ImportLog.push({ ...structuredClone(api.data.ImportLog[0]), ImportID: 'w4-g', ImportStatus: 'Processing' });
  const before = api.writes.length;
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row()], 'w4-h'), fileInfo, now: W4_NOW }),
    (error) => error.code === 'CONFLICT' && error.recoverable !== true,
  );
  assert.equal(api.writes.length, before);
});

// ---- W5: не продолжать свежую строку Processing другой вкладки или попытки ----

const W5_T0 = new Date('2026-12-10T12:00:00Z');
const at = (ms) => new Date(W5_T0.getTime() + ms);
const failing = (code) => async () => { throw Object.assign(new Error('сеть'), { code }); };

/** Вкладка A регистрирует файл в W5_T0 и обрывается на записи листа failAt. */
async function startedByA(api, failAt, importId = 'w5-a') {
  const tabA = tabOf(api, { beforeAppend: { [failAt]: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  const pa = await preview([row()], importId);
  await assert.rejects(commitImport({ sheetsApi: tabA, preview: pa, fileInfo, now: W5_T0 }));
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
  return pa;
}

const sheetSizes = (api) => ['Transactions', 'ChangeLog', 'ImportDuplicates', 'ImportLog'].map((name) => api.data[name].length);

test('W5: порог равен трём минутам', () => {
  assert.equal(RESUME_GRACE_MS, 3 * 60 * 1000);
});

test('W5 а: свежая строка Processing вкладки A — вкладка B за 10 секунд до порога получает CONFLICT recoverable true и ничего не пишет', async () => {
  const api = memorySheets();
  await startedByA(api, 'Transactions');
  const sizes = sheetSizes(api);
  const writes = api.writes.length;
  const tabB = tabOf(api);
  await assert.rejects(
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w5-b'), fileInfo, now: at(RESUME_GRACE_MS - 10_000) }),
    (error) => error.code === 'CONFLICT' && error.recoverable === true
      && /только что начали импортировать в другой вкладке или попытке\. Подождите несколько минут, перезагрузите страницу и загрузите файл заново\./.test(error.message),
  );
  assert.deepEqual(tabB.writes, [], 'ни одной записи: ни Transactions, ни ChangeLog, ни ImportDuplicates, ни ImportLog');
  assert.equal(api.writes.length, writes);
  assert.deepEqual(sheetSizes(api), sizes);
});

test('W5 б: через 3 минуты и 1 секунду вкладка B продолжает импорт под ImportID вкладки A без задвоения', async () => {
  const api = memorySheets();
  await startedByA(api, 'Transactions');
  const result = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w5-b'), fileInfo, now: at(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'w5-a');
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.Transactions.length, 1);
  assert.equal(api.data.ChangeLog.length, 1);
  assert.ok(api.data.Transactions.every((tx) => tx.ImportID === 'w5-a'));
});

test('W5 в: повтор в той же вкладке с тем же preview сразу после ошибки не блокируется', async () => {
  const api = memorySheets();
  const pa = await startedByA(api, 'Transactions');
  const result = await commitImport({ sheetsApi: api, preview: pa, fileInfo, now: at(1000) });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'w5-a');
  assert.equal(api.data.ImportLog.length, 1);
  assert.equal(api.data.Transactions.length, 1);
});

test('W5 г: у свежей строки A уже есть Transactions — вкладка B блокируется так же, а после порога завершает без второго набора', async () => {
  const api = memorySheets();
  await startedByA(api, 'ChangeLog');
  assert.equal(api.data.Transactions.length, 1);
  const sizes = sheetSizes(api);
  const tabB = tabOf(api);
  await assert.rejects(
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w5-b'), fileInfo, now: at(60_000) }),
    (error) => error.code === 'CONFLICT' && error.recoverable === true,
  );
  assert.deepEqual(tabB.writes, []);
  assert.deepEqual(sheetSizes(api), sizes);

  const result = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w5-c'), fileInfo, now: at(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importId, 'w5-a');
  assert.equal(result.importStatus, 'Completed');
  assert.equal(api.data.Transactions.length, 1);
});

test('W5 д: CreatedAt в будущем (часы расходятся) — блокируется', async () => {
  const api = memorySheets();
  await startedByA(api, 'Transactions');
  api.data.ImportLog[0].CreatedAt = at(10 * 60 * 1000).toISOString();
  const tabB = tabOf(api);
  await assert.rejects(
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w5-b'), fileInfo, now: at(RESUME_GRACE_MS + 1000) }),
    (error) => error.code === 'CONFLICT' && error.recoverable === true,
  );
  assert.deepEqual(tabB.writes, []);
});

test('W5 е: CreatedAt не разбирается — правило W5 не блокирует', async () => {
  const api = memorySheets();
  await startedByA(api, 'Transactions');
  api.data.ImportLog[0].CreatedAt = 'не дата';
  // Правило W5 пропускает строку. Дальше импорт останавливает прежняя проверка времени
  // (CreatedAt продолжаемой строки становится временем импорта) — это не CONFLICT W5 и без записи.
  const tabB = tabOf(api);
  await assert.rejects(
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w5-b'), fileInfo, now: at(1000) }),
    (error) => error.code !== 'CONFLICT' && !/только что начали импортировать/.test(error.message),
  );
  assert.deepEqual(tabB.writes, []);
});

test('W5: первая попытка упала до регистрации — CreatedAt берётся из момента регистрации, свежую строку другая вкладка не продолжает', async () => {
  const api = memorySheets();
  const pa = await preview([row()], 'w5-late-a');
  // первая попытка A падает на первом чтении, до любой записи
  const broken = { ...api, readSheet: failing('AUTH_REQUIRED') };
  await assert.rejects(commitImport({ sheetsApi: broken, preview: pa, fileInfo, now: W5_T0 }));
  // через 5 минут A повторяет с тем же preview, регистрируется и обрывается на Transactions
  const tabA = tabOf(api, { beforeAppend: { Transactions: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  await assert.rejects(commitImport({ sheetsApi: tabA, preview: pa, fileInfo, now: at(5 * 60 * 1000) }));
  assert.equal(api.data.ImportLog[0].CreatedAt, at(5 * 60 * 1000).toISOString());
  const tabB = tabOf(api);
  await assert.rejects(
    commitImport({ sheetsApi: tabB, preview: await preview([row()], 'w5-late-b'), fileInfo, now: at(5 * 60 * 1000 + 1000) }),
    (error) => error.code === 'CONFLICT' && error.recoverable === true,
  );
  assert.deepEqual(tabB.writes, []);
});

test('W5: проигравшая вкладка с сохранённым кэшем после порога продолжает строку победителя только под его ImportID и без своих строк', async () => {
  const api = memorySheets();
  const bothRegistered = gate();
  let registered = 0;
  const beforeAppend = { ImportLog: async () => { registered += 1; if (registered === 2) bothRegistered.open(); await bothRegistered.wait(); } };
  const tabA = tabOf(api, { beforeAppend: { ...beforeAppend, Transactions: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  const tabB = tabOf(api, { beforeAppend });
  // у B падает повторное чтение журнала после регистрации: кэш commitState не сбрасывается
  let logReadsB = 0;
  const readB = tabB.readSheet;
  tabB.readSheet = async (name) => {
    if (name === 'ImportLog' && ++logReadsB === 3) throw Object.assign(new Error('сеть'), { code: 'NETWORK_TIMEOUT_OR_ERROR' });
    return readB(name);
  };
  const pa = await preview([row()], 'w5-win');
  const pb = await preview([row()], 'w5-lose');
  const [ra, rb] = await Promise.allSettled([
    commitImport({ sheetsApi: tabA, preview: pa, fileInfo, now: W5_T0 }),
    commitImport({ sheetsApi: tabB, preview: pb, fileInfo, now: W5_T0 }),
  ]);
  assert.equal(ra.status, 'rejected');
  assert.equal(rb.status, 'rejected');
  const winnerId = api.data.ImportLog[0].ImportID;
  const lastTry = winnerId === 'w5-win' ? pb : pa;
  assert.equal(api.data.Transactions.length, 0);
  const result = await commitImport({ sheetsApi: api, preview: lastTry, fileInfo, now: at(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importId, winnerId);
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 1);
  assert.equal(api.data.Transactions.length, 1);
  assert.ok(api.data.Transactions.every((tx) => tx.ImportID === winnerId));
  assert.ok(api.data.ChangeLog.every((change) => change.Reason === `Import ${winnerId}`));
});

// ---- W6: без Bank, AccountID или FileHash импорт отклоняется до обращения к API ----

/** Имитация таблицы, которая считает любые обращения. */
function countingSheets() {
  const api = memorySheets();
  let calls = 0;
  return {
    api,
    calls: () => calls,
    sheets: {
      readSheet: (name) => { calls += 1; return api.readSheet(name); },
      appendRowsBatch: (name, rows) => { calls += 1; return api.appendRowsBatch(name, rows); },
      updateImportLogStatus: (id, changes) => { calls += 1; return api.updateImportLogStatus(id, changes); },
    },
  };
}

for (const field of ['bank', 'accountId', 'hash']) {
  for (const [label, value] of [['пустой', ''], ['из пробелов', '   ']]) {
    test(`W6: ${field} ${label} — BLOCKED, recoverable false, ни одного обращения к API`, async () => {
      const { sheets, calls, api } = countingSheets();
      const p = await preview([row(field === 'bank' ? { bank: value } : field === 'accountId' ? { accountId: value } : {})], `w6-${field}`);
      const info = { ...fileInfo, ...(field === 'hash' ? { hash: value } : {}), ...(field === 'bank' ? { bank: value } : {}), ...(field === 'accountId' ? { accountId: value } : {}) };
      await assert.rejects(
        commitImport({ sheetsApi: sheets, preview: p, fileInfo: info, now: new Date('2026-12-10T10:00:00Z') }),
        (error) => error.code === 'BLOCKED' && error.recoverable === false,
      );
      assert.equal(calls(), 0);
      assert.equal(api.data.ImportLog.length, 0);
    });
  }
}

test('W6: хеш не передан вовсе — BLOCKED без обращений к API', async () => {
  const { sheets, calls } = countingSheets();
  await assert.rejects(
    commitImport({ sheetsApi: sheets, preview: await preview([row()], 'w6-nohash'), fileInfo: { name: 'x.pdf', size: 1 }, now: new Date('2026-12-10T10:00:00Z') }),
    (error) => error.code === 'BLOCKED' && error.recoverable === false,
  );
  assert.equal(calls(), 0);
});

test('W6: все три значения заполнены — поведение прежнее', async () => {
  const { sheets, api } = countingSheets();
  const result = await commitImport({ sheetsApi: sheets, preview: await preview([row()], 'w6-ok'), fileInfo, now: new Date('2026-12-10T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(api.data.ImportLog[0].Bank, 'Kaspi');
  assert.equal(api.data.ImportLog[0].AccountID, 'ACC-1');
  assert.equal(api.data.ImportLog[0].FileHash, fileInfo.hash);
  const again = await commitImport({ sheetsApi: sheets, preview: await preview([row()], 'w6-ok-2'), fileInfo, now: new Date('2026-12-10T11:00:00Z') });
  assert.equal(again.alreadyCompleted, true);
});

// ---- W7: итоговый статус только если в Transactions столько строк, сколько ожидается ----

const W7_T0 = new Date('2026-12-11T09:00:00Z');
const w7At = (ms) => new Date(W7_T0.getTime() + ms);

/** Вкладка A записала Transactions (две операции) и оборвалась на ChangeLog. */
async function w7Partial(api) {
  const tabA = tabOf(api, { beforeAppend: { ChangeLog: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  await assert.rejects(commitImport({ sheetsApi: tabA, preview: await preview([row(), row({ amount: '50,00' })], 'w7-a'), fileInfo, now: W7_T0 }));
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
}

/** Обёртка, которая на n-м чтении Transactions «теряет» или портит строки. */
function readTransactionsAs(api, n, transform) {
  let reads = 0;
  return { ...api, readSheet: async (name) => {
    const result = await api.readSheet(name);
    if (name === 'Transactions' && ++reads === n) result.rows = transform(result.rows);
    return result;
  } };
}

test('W7 а: при возобновлении часть строк этого ImportID удалена из таблицы — не Completed, UNKNOWN, ImportLog остаётся Processing', async () => {
  const api = memorySheets();
  await w7Partial(api);
  api.data.Transactions.pop();
  const writes = api.writes.length;
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w7-b'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) }),
    (error) => error.code === 'UNKNOWN' && error.recoverable === false,
  );
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
  assert.equal(api.data.Transactions.length, 1, 'недостающие строки не дописываются');
  assert.ok(api.writes.slice(writes).every((write) => write.name !== 'Transactions'));
});

test('W7 б: при возобновлении полный набор строк — Completed как раньше', async () => {
  const api = memorySheets();
  await w7Partial(api);
  const result = await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w7-c'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'w7-a');
  assert.equal(result.importedCount, 2);
});

test('W7 б: повтор в той же вкладке после обрыва — Completed', async () => {
  const api = memorySheets();
  const tabA = tabOf(api, { beforeAppend: { ChangeLog: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  const pa = await preview([row(), row()], 'w7-same');
  await assert.rejects(commitImport({ sheetsApi: tabA, preview: pa, fileInfo, now: W7_T0 }));
  const result = await commitImport({ sheetsApi: api, preview: pa, fileInfo, now: w7At(1000) });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 2);
});

test('W7 в: обычная запись, таблица вернула меньше строк, чем записано — не Completed, UNKNOWN', async () => {
  const api = memorySheets();
  // чтения Transactions: проверка доступа, ensureRows, итоговое — портим третье
  const lossy = readTransactionsAs(api, 3, (rows) => rows.slice(1));
  await assert.rejects(
    commitImport({ sheetsApi: lossy, preview: await preview([row(), row({ amount: '50,00' })], 'w7-lossy'), fileInfo, now: W7_T0 }),
    (error) => error.code === 'UNKNOWN' && error.recoverable === false,
  );
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
});

test('W7 в: обычная запись, число строк то же, но отпечаток другой — UNKNOWN', async () => {
  const api = memorySheets();
  const changed = readTransactionsAs(api, 3, (rows) => rows.map((r, i) => (i === 0 ? { ...r, values: { ...r.values, Fingerprint: 'другой' } } : r)));
  await assert.rejects(
    commitImport({ sheetsApi: changed, preview: await preview([row(), row({ amount: '50,00' })], 'w7-fp'), fileInfo, now: W7_T0 }),
    (error) => error.code === 'UNKNOWN',
  );
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
});

test('W7 г: одинаковые операции внутри выписки, дубликаты с importedCount 0, alreadyCompleted и CompletedWithWarnings работают как прежде', async () => {
  const api = memorySheets();
  const same = await commitImport({ sheetsApi: api, preview: await preview([row(), row()], 'w7-twins'), fileInfo, now: W7_T0 });
  assert.equal(same.importStatus, 'Completed');
  assert.equal(same.importedCount, 2);

  // тот же набор из другого файла: обе операции — дубликаты существующих, записывать нечего
  const dup = await commitImport({ sheetsApi: api, preview: await preview([row(), row()], 'w7-dup'), fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: w7At(1000) });
  assert.equal(dup.importedCount, 0);
  assert.equal(dup.duplicateCount, 2);
  assert.ok(['Completed', 'CompletedWithWarnings'].includes(dup.importStatus));

  const again = await commitImport({ sheetsApi: api, preview: await preview([row(), row()], 'w7-again'), fileInfo, now: w7At(2000) });
  assert.equal(again.alreadyCompleted, true);

  const warn = await preview([row({ amount: '70,00' })], 'w7-warn');
  warn.warnings = ['выдуманное предупреждение'];
  const warned = await commitImport({ sheetsApi: api, preview: warn, fileInfo: { ...fileInfo, hash: 'd'.repeat(64) }, now: w7At(3000) });
  assert.equal(warned.importStatus, 'CompletedWithWarnings');
  assert.equal(warned.importedCount, 1);
});

test('W7: набор дубликатов изменился между попытками — возобновление после записи Transactions завершается, а не UNKNOWN', async () => {
  const api = memorySheets();
  const ops = () => [row(), row({ amount: '50,00' })];
  // A регистрирует файл X (2 операции) и обрывается до Transactions
  const tabA = tabOf(api, { beforeAppend: { Transactions: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  await assert.rejects(commitImport({ sheetsApi: tabA, preview: await preview(ops(), 'w7-x-a'), fileInfo, now: W7_T0 }));
  assert.equal(api.data.ImportLog[0].ImportedCount, 2);
  // другой файл Y с одной из этих операций завершён
  const y = await commitImport({ sheetsApi: api, preview: await preview([row({ amount: '50,00' })], 'w7-y'), fileInfo: { ...fileInfo, hash: 'e'.repeat(64) }, now: w7At(1000) });
  assert.equal(y.importStatus, 'Completed');
  // B после порога продолжает строку A: одна операция теперь дубликат, пишется одна; обрыв на ChangeLog
  const tabB = tabOf(api, { beforeAppend: { ChangeLog: failing('NETWORK_TIMEOUT_OR_ERROR') } });
  const pb = await preview(ops(), 'w7-x-b');
  await assert.rejects(commitImport({ sheetsApi: tabB, preview: pb, fileInfo, now: w7At(RESUME_GRACE_MS + 2000) }));
  assert.equal(api.data.Transactions.filter((tx) => tx.ImportID === 'w7-x-a').length, 1);
  // повтор в той же вкладке и загрузка после перезагрузки — Completed с одной операцией
  const retry = await commitImport({ sheetsApi: api, preview: pb, fileInfo, now: w7At(RESUME_GRACE_MS + 3000) });
  assert.equal(retry.importStatus, 'Completed');
  assert.equal(retry.importedCount, 1);
});

// W8: только точное совпадение (Fingerprint, SourceID) исключает операцию; Composite — возможный дубликат, операция записывается.
async function w8Base(description, importId, hash) {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description })], importId), fileInfo: { ...fileInfo, hash: hash.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') });
  return api;
}

for (const order of ['новая-первой', 'точная-первой']) {
  test(`W8: точный дубль исключается, новая операция с той же датой и суммой записывается (${order})`, async () => {
    const api = await w8Base('Покупка Shop old', 'w8-base-' + order, 'c');
    const fresh = row({ description: 'Покупка Cafe new' });
    const exact = row({ description: 'Покупка Shop old' });
    const p = await preview(order === 'новая-первой' ? [fresh, exact] : [exact, fresh], 'w8-new-' + order);
    const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'd'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
    assert.equal(result.importedCount, 1);
    assert.equal(result.duplicateCount, 1);
    assert.equal(result.possibleDuplicateCount, 0);
    assert.deepEqual(api.data.Transactions.map((tx) => tx.Description).sort(), ['Покупка Cafe new', 'Покупка Shop old']);
    assert.equal(api.data.ImportDuplicates.length, 1);
    assert.equal(api.data.ImportDuplicates[0].MatchMethod, 'Fingerprint');
    assert.equal(result.importStatus, 'Completed');
  });
}

test('W8: совпадение только по дате и сумме не исключает операцию — запись, Pending в ImportDuplicates, CompletedWithWarnings', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-c-base', 'e');
  const p = await preview([row({ description: 'Перевод Другой получатель' })], 'w8-c-new');
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'f'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 0);
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  assert.equal(api.data.Transactions.length, 2);
  const [dup] = api.data.ImportDuplicates;
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.equal(dup.MatchMethod, 'Composite');
  assert.equal(dup.Decision, 'Pending');
  assert.equal(dup.DraftID, await txId(p, 0));
  assert.ok(api.data.Transactions.some((tx) => tx.TransactionID === dup.DraftID));
  const log = api.data.ImportLog.at(-1);
  assert.equal(log.ImportStatus, 'CompletedWithWarnings');
  assert.equal(log.DuplicateCount, 0);
  assert.match(log.Warnings, /Возможные дубликаты/);
});

test('W8: две новые операции против одной существующей с той же датой и суммой — одна пара Composite, обе записаны', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-two-base', '1');
  const p = await preview([row({ description: 'Покупка Кафе' }), row({ description: 'Покупка Аптека' })], 'w8-two-new');
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 2);
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.equal(api.data.Transactions.length, 3);
});

test('W8: возобновление после перезагрузки страницы сохраняет возможный дубликат одной строкой, DraftID указывает на записанную операцию', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-r-base', '3');
  let failFinal = true;
  const flaky = { ...api, async updateImportLogStatus(id, changes) {
    if (failFinal) { failFinal = false; const e = new Error('сеть'); e.code = 'NETWORK'; throw e; }
    return api.updateImportLogStatus(id, changes);
  } };
  const first = await preview([row({ description: 'Перевод Другой получатель' })], 'w8-r-new');
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: first, fileInfo: { ...fileInfo, hash: '4'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') }));
  assert.equal(api.data.ImportDuplicates.length, 1);
  const writtenId = await txId(first, 0);
  // перезагрузка: новый preview с новыми DraftID
  const reloaded = await preview([row({ description: 'Перевод Другой получатель' })], 'w8-r-reload');
  assert.notEqual(reloaded.drafts[0].draftId, writtenId);
  const result = await commitImport({ sheetsApi: flaky, preview: reloaded, fileInfo: { ...fileInfo, hash: '4'.repeat(64) }, now: new Date('2026-12-09T11:10:00Z') });
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  assert.equal(result.importedCount, 1);
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.equal(api.data.ImportDuplicates[0].DraftID, writtenId);
  assert.equal(api.data.Transactions.length, 2);
});

test('W8: совпадение по SourceID исключает операцию и при другом описании', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка Старое', sourceTransactionId: 'SRC-9' })], 'w8-s-base'), fileInfo: { ...fileInfo, hash: '5'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') });
  const result = await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка Новое', sourceTransactionId: 'SRC-9' })], 'w8-s-new'), fileInfo: { ...fileInfo, hash: '6'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 0);
  assert.equal(result.duplicateCount, 1);
  assert.equal(api.data.ImportDuplicates[0].MatchMethod, 'SourceID');
});

const markInvalid = (draft) => { if (draft.check) draft.check.errors = ['выдуманная ошибка проверки']; else draft.validationErrors = ['выдуманная ошибка проверки']; };

test('W8: черновик с ошибкой проверки не занимает существующую строку — возможный дубликат достаётся записанной операции', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-inv-base', '7');
  const p = await preview([row({ description: 'Покупка Cafe A' }), row({ description: 'Покупка Cafe B' })], 'w8-inv-new');
  markInvalid(p.drafts[0]);
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: '8'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 1);
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.equal(api.data.ImportDuplicates[0].DraftID, await txId(p, 1));
});

test('W8: черновик с ошибкой проверки не занимает точный дубль — идентичный валидный черновик исключается', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-inv2-base', '9');
  const p = await preview([row({ description: 'Покупка Shop old' }), row({ description: 'Покупка Shop old' })], 'w8-inv2-new');
  markInvalid(p.drafts[0]);
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: '0'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 0);
  assert.equal(result.duplicateCount, 1);
  assert.equal(api.data.Transactions.length, 1);
});

test('W8: сбой до записи ImportDuplicates, затем перезагрузка — возможный дубликат привязан к записанной операции по Fingerprint', async () => {
  const api = await w8Base('Покупка Shop old', 'w8-rd-base', 'a');
  let failDuplicates = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'ImportDuplicates' && failDuplicates) { failDuplicates = false; const e = new Error('сеть'); e.code = 'NETWORK'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const first = await preview([row({ description: 'Перевод Другой получатель' })], 'w8-rd-new');
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: first, fileInfo: { ...fileInfo, hash: 'b'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') }));
  assert.equal(api.data.ImportDuplicates.length, 0);
  const reloaded = await preview([row({ description: 'Перевод Другой получатель' })], 'w8-rd-reload');
  const result = await commitImport({ sheetsApi: flaky, preview: reloaded, fileInfo: { ...fileInfo, hash: 'b'.repeat(64) }, now: new Date('2026-12-09T11:10:00Z') });
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  assert.equal(result.possibleDuplicateCount, 1);
  assert.equal(api.data.ImportDuplicates.length, 1);
  assert.equal(api.data.ImportDuplicates[0].DraftID, await txId(first, 0));
});

test('W9: A падает на записи Transactions, B записывает ту же операцию, повтор A в той же вкладке не пишет её второй раз', async () => {
  const api = memorySheets();
  let failTx = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'Transactions' && failTx) { failTx = false; const e = new Error('429'); e.code = 'RATE_LIMITED'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const pA = await preview([row({ description: 'Покупка X' })], 'w9-a');
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: pA, fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }), (error) => error.recoverable === true);
  const rB = await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка X' })], 'w9-b'), fileInfo: { ...fileInfo, hash: 'd'.repeat(64) }, now: new Date('2026-12-09T10:01:00Z') });
  assert.equal(rB.importedCount, 1);
  const rA = await commitImport({ sheetsApi: flaky, preview: pA, fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-09T10:02:00Z') });
  assert.equal(rA.importStatus, 'Completed');
  assert.equal(rA.importedCount, 0);
  assert.equal(rA.duplicateCount, 1);
  assert.equal(api.data.Transactions.length, 1);
  const logA = api.data.ImportLog.find((item) => item.ImportID === 'w9-a');
  assert.equal(logA.ImportStatus, 'Completed');
  assert.equal(logA.ImportedCount, 0);
  assert.equal(logA.DuplicateCount, 1);
  assert.equal(api.data.ImportLog.length, 2);
});

test('W9: повтор после сбоя на ChangeLog (операции уже записаны) не пересчитывает набор и не пишет второй раз', async () => {
  const api = memorySheets();
  let failChange = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'ChangeLog' && failChange) { failChange = false; const e = new Error('503'); e.code = 'SERVICE_UNAVAILABLE'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const p = await preview([row({ description: 'Покупка Y' }), row({ description: 'Покупка Y' })], 'w9-c');
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: p, fileInfo: { ...fileInfo, hash: 'e'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }));
  const result = await commitImport({ sheetsApi: flaky, preview: p, fileInfo: { ...fileInfo, hash: 'e'.repeat(64) }, now: new Date('2026-12-09T10:01:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importedCount, 2);
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ChangeLog.length, 2);
});

test('W10: у двух импортов разные ChangeGroupID', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка G1' })], 'w10-a'), fileInfo: { ...fileInfo, hash: '1'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') });
  await commitImport({ sheetsApi: api, preview: await preview([row({ date: '2026-12-05', description: 'Покупка G2' })], 'w10-b'), fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  const group = (importId) => new Set(api.data.ChangeLog.filter((item) => item.Reason === `Import ${importId}`).map((item) => item.ChangeGroupID));
  assert.equal(group('w10-a').size, 1);
  assert.equal(group('w10-b').size, 1);
  assert.notEqual([...group('w10-a')][0], [...group('w10-b')][0]);
});

test('W10: после перезагрузки страницы возобновлённый импорт сохраняет свою ChangeGroupID', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка G0' })], 'w10-other'), fileInfo: { ...fileInfo, hash: '3'.repeat(64) }, now: new Date('2026-12-09T09:00:00Z') });
  let failFinal = true;
  const flaky = { ...api,
    async updateImportLogStatus(id, changes) {
      if (failFinal) { failFinal = false; const e = new Error('сеть'); e.code = 'NETWORK'; throw e; }
      return api.updateImportLogStatus(id, changes);
    } };
  const ops = () => [row({ date: '2026-12-07', description: 'Покупка R1' }), row({ date: '2026-12-08', description: 'Покупка R2' })];
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w10-r'), fileInfo: { ...fileInfo, hash: '4'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }));
  const before = api.data.ChangeLog.filter((item) => item.Reason === 'Import w10-r');
  assert.equal(before.length, 2);
  const result = await commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w10-r-reload'), fileInfo: { ...fileInfo, hash: '4'.repeat(64) }, now: new Date('2026-12-09T10:10:00Z') });
  assert.equal(result.importStatus, 'Completed');
  const groups = new Set(api.data.ChangeLog.filter((item) => item.Reason === 'Import w10-r').map((item) => item.ChangeGroupID));
  assert.equal(groups.size, 1);
  assert.equal([...groups][0], before[0].ChangeGroupID);
  const other = api.data.ChangeLog.find((item) => item.Reason === 'Import w10-other').ChangeGroupID;
  assert.notEqual([...groups][0], other);
});

test('W10: сбой на ChangeLog и перезагрузка — новые события получают свою группу, а не группу чужого импорта', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка G0' })], 'w10-o2'), fileInfo: { ...fileInfo, hash: '5'.repeat(64) }, now: new Date('2026-12-09T09:00:00Z') });
  let failChange = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'ChangeLog' && failChange) { failChange = false; const e = new Error('503'); e.code = 'SERVICE_UNAVAILABLE'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const ops = () => [row({ date: '2026-12-07', description: 'Покупка R1' })];
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w10-c'), fileInfo: { ...fileInfo, hash: '6'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }));
  assert.equal(api.data.ChangeLog.filter((item) => item.Reason === 'Import w10-c').length, 0);
  const result = await commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w10-c-reload'), fileInfo: { ...fileInfo, hash: '6'.repeat(64) }, now: new Date('2026-12-09T10:10:00Z') });
  assert.equal(result.importStatus, 'Completed');
  const mine = api.data.ChangeLog.find((item) => item.Reason === 'Import w10-c').ChangeGroupID;
  const other = api.data.ChangeLog.find((item) => item.Reason === 'Import w10-o2').ChangeGroupID;
  assert.notEqual(mine, other);
});

test('W11: частично заполненная строка в Transactions — BLOCKED с номером строки, recoverable false, записи нет', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Покупка W11' })], 'w11-a'), fileInfo: { ...fileInfo, hash: '7'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') });
  const broken = Object.fromEntries(SHEET_SCHEMAS.Transactions.map((header) => [header, null]));
  broken.Description = 'выдуманная ручная строка';
  api.data.Transactions.push(broken);
  const writesBefore = api.data.ImportLog.length;
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row({ date: '2026-12-06', description: 'Покупка Z' })], 'w11-b'), fileInfo: { ...fileInfo, hash: '8'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') }),
    (error) => error.code === 'BLOCKED' && error.recoverable === false && /строка 3/.test(error.message),
  );
  assert.equal(api.data.ImportLog.length, writesBefore);
});

test('W11: ошибка данных выписки (отрицательный остаток) — BLOCKED, recoverable false, не FAILED', async () => {
  const api = memorySheets();
  const p = await buildPreviewFromParsed({ parsed: [row()], expected: {}, info: { ...info, closingBalance: '-5,00' }, unmapped: [], warnings: [] }, { importId: 'w11-neg', idFactory });
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: '9'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }),
    (error) => error.code === 'BLOCKED' && error.recoverable === false,
  );
  assert.equal(api.data.ImportLog.length, 0);
});

for (const code of ['INVALID_ROW', 'UNKNOWN_COLUMNS']) {
  test(`W11: ${code} от API — BLOCKED, recoverable false`, async () => {
    const api = memorySheets();
    const failing = { ...api, async appendRowsBatch() { const e = new Error('строка не прошла проверку'); e.code = code; throw e; } };
    await assert.rejects(
      commitImport({ sheetsApi: failing, preview: await preview([row()], 'w11-' + code), fileInfo: { ...fileInfo, hash: 'a'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') }),
      (error) => error.code === 'BLOCKED' && error.recoverable === false,
    );
  });
}

test('W12: одинаковые предупреждения группируются, длинный список обрезается с пометкой', async () => {
  const { formatWarnings, WARNINGS_LIMIT } = await import('../js/import-commit.js');
  assert.equal(formatWarnings(['А', 'Б', 'А', 'А']), 'А ×3\nБ');
  assert.equal(formatWarnings([]), '');
  const many = Array.from({ length: 1000 }, (_, index) => `Выдуманное предупреждение номер ${index} `.padEnd(120, '.'));
  const text = formatWarnings(many);
  assert.ok(text.length <= 50000);
  assert.ok(text.length > WARNINGS_LIMIT - 200);
  assert.match(text, /… и ещё \d+ сообщений не показано$/);
  assert.ok(formatWarnings(['x'.repeat(60000)]).length <= 50000);
});

test('W12: импорт с 1000 разными предупреждениями завершается, Warnings не длиннее 50 000 символов', async () => {
  const api = memorySheets();
  const p = await preview([row()], 'w12-many');
  p.warnings = Array.from({ length: 1000 }, (_, index) => `Выдуманное предупреждение номер ${index} `.padEnd(120, '.'));
  const result = await commitImport({ sheetsApi: api, preview: p, fileInfo: { ...fileInfo, hash: 'b'.repeat(64) }, now: new Date('2026-12-09T10:00:00Z') });
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  const log = api.data.ImportLog[0];
  assert.ok(log.Warnings.length <= 50000);
  assert.equal(log.WarningCount, 1000);
});

function fakeLocks() {
  const held = new Set();
  return {
    held,
    async request(name, options, callback) {
      if (held.has(name)) {
        if (options?.ifAvailable) return callback(null);
        throw new Error('fake locks: waiting is not modelled');
      }
      held.add(name);
      try { return await callback({ name }); } finally { held.delete(name); }
    },
  };
}

test('W13: пока одна вкладка пишет импорт, вторая получает IMPORT_IN_PROGRESS без обращения к API', async () => {
  const api = memorySheets();
  const locks = fakeLocks();
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const slow = { ...api,
    async readSheet(name) { calls += 1; if (calls === 1) await gate; return api.readSheet(name); } };
  const first = commitImport({ sheetsApi: slow, locks, preview: await preview([row({ description: 'Покупка L1' })], 'w13-a'), fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') });
  let secondCalls = 0;
  const counted = { ...api, async readSheet(name) { secondCalls += 1; return api.readSheet(name); } };
  await assert.rejects(
    commitImport({ sheetsApi: counted, locks, preview: await preview([row({ description: 'Покупка L1' })], 'w13-b'), fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-10T10:00:01Z') }),
    (error) => error.code === 'IMPORT_IN_PROGRESS' && error.recoverable === true,
  );
  assert.equal(secondCalls, 0);
  releaseFirst();
  const result = await first;
  assert.equal(result.importStatus, 'Completed');
  assert.equal(locks.held.size, 0);
  const retry = await commitImport({ sheetsApi: api, locks, preview: await preview([row({ description: 'Покупка L1' })], 'w13-b2'), fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-10T10:01:00Z') });
  assert.equal(retry.alreadyCompleted, true);
  assert.equal(api.data.Transactions.length, 1);
});

test('W13: блокировка снимается и после ошибки импорта', async () => {
  const api = memorySheets();
  const locks = fakeLocks();
  const failing = { ...api, async appendRowsBatch() { const e = new Error('503'); e.code = 'SERVICE_UNAVAILABLE'; throw e; } };
  await assert.rejects(commitImport({ sheetsApi: failing, locks, preview: await preview([row()], 'w13-f'), fileInfo: { ...fileInfo, hash: 'd'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') }));
  assert.equal(locks.held.size, 0);
});

test('W13: без Web Locks (locks: null) импорт работает как раньше', async () => {
  const api = memorySheets();
  const result = await commitImport({ sheetsApi: api, locks: null, preview: await preview([row()], 'w13-n'), fileInfo: { ...fileInfo, hash: 'e'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
});

test('W13: без ключа locks используется navigator.locks браузера (Node) — занятая блокировка даёт IMPORT_IN_PROGRESS', async () => {
  assert.equal(typeof globalThis.navigator?.locks?.request, 'function');
  const api = memorySheets();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let acquired;
  const acquiredPromise = new Promise((resolve) => { acquired = resolve; });
  const holder = globalThis.navigator.locks.request('pfa-import-commit', async () => { acquired(); await held; });
  await acquiredPromise;
  await assert.rejects(
    lockedCommitImport({ sheetsApi: api, preview: await preview([row()], 'w13-real'), fileInfo: { ...fileInfo, hash: 'f'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') }),
    (error) => error.code === 'IMPORT_IN_PROGRESS',
  );
  release();
  await holder;
  const result = await lockedCommitImport({ sheetsApi: api, preview: await preview([row()], 'w13-real'), fileInfo: { ...fileInfo, hash: 'f'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
});

test('W13: менеджер блокировок отказал до начала импорта (SecurityError) — импорт идёт без блокировки', async () => {
  const api = memorySheets();
  const refusing = { async request() { const e = new Error('opaque origin'); e.name = 'SecurityError'; throw e; } };
  const result = await commitImport({ sheetsApi: api, locks: refusing, preview: await preview([row()], 'w13-sec'), fileInfo: { ...fileInfo, hash: '0'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') });
  assert.equal(result.importStatus, 'Completed');
});

test('W15: TransactionID не зависит от DraftID, различает одинаковые операции и ImportID, формат UUID v8', async () => {
  const ops = () => [row({ description: 'Покупка S1' }), row({ description: 'Покупка S1' }), row({ date: '2026-12-07', description: 'Покупка S2' })];
  const a = await preview(ops(), 'w15-x');
  const b = await preview(ops(), 'w15-x');
  assert.notEqual(a.drafts[0].draftId, b.drafts[0].draftId);
  const idsA = await Promise.all([0, 1, 2].map((i) => txId(a, i, 'IMP-1')));
  const idsB = await Promise.all([0, 1, 2].map((i) => txId(b, i, 'IMP-1')));
  assert.deepEqual(idsA, idsB);
  assert.equal(new Set(idsA).size, 3);
  assert.notEqual(await txId(a, 0, 'IMP-2'), idsA[0]);
  for (const id of idsA) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('W15: сбой на ChangeLog, перезагрузка — операции записаны под постоянными ID, второго набора и лишних событий нет', async () => {
  const api = memorySheets();
  let failChange = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'ChangeLog' && failChange) { failChange = false; const e = new Error('503'); e.code = 'SERVICE_UNAVAILABLE'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const ops = () => [row({ description: 'Покупка P1' }), row({ description: 'Покупка P1' })];
  const first = await preview(ops(), 'w15-p');
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: first, fileInfo: { ...fileInfo, hash: '1'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') }));
  const expected = new Set([await txId(first, 0), await txId(first, 1)]);
  assert.deepEqual(new Set(api.data.Transactions.map((item) => item.TransactionID)), expected);
  const result = await commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w15-p-reload'), fileInfo: { ...fileInfo, hash: '1'.repeat(64) }, now: new Date('2026-12-10T10:10:00Z') });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(api.data.Transactions.length, 2);
  assert.deepEqual(new Set(api.data.ChangeLog.map((item) => item.TransactionID)), expected);
  assert.equal(api.data.ChangeLog.length, 2);
});

test('W15: два устройства продолжают одну старую строку Processing, второе дописывает после первого — второго набора нет, второе получает alreadyCompleted (одновременный append в одну секунду не защищён)', async () => {
  const api = memorySheets();
  let failTx = true;
  const flaky = { ...api, async appendRowsBatch(name, rows) {
    if (name === 'Transactions' && failTx) { failTx = false; const e = new Error('503'); e.code = 'SERVICE_UNAVAILABLE'; throw e; }
    return api.appendRowsBatch(name, rows);
  } };
  const ops = () => [row({ description: 'Покупка D1' }), row({ date: '2026-12-07', description: 'Покупка D2' })];
  await assert.rejects(commitImport({ sheetsApi: flaky, preview: await preview(ops(), 'w15-d'), fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: new Date('2026-12-10T10:00:00Z') }));
  assert.equal(api.data.Transactions.length, 0);
  const later = new Date('2026-12-10T10:05:00Z');
  // Device C has read the sheet (nothing written yet) and is about to append; device B completes first.
  let releaseC; const gate = new Promise((resolve) => { releaseC = resolve; });
  let reached; const atGate = new Promise((resolve) => { reached = resolve; });
  let txReads = 0;
  const deviceC = { ...api, async readSheet(name) {
    if (name === 'Transactions' && ++txReads === 2) { reached(); await gate; }
    return api.readSheet(name);
  } };
  const c = commitImport({ sheetsApi: deviceC, preview: await preview(ops(), 'w15-d-c'), fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: later });
  await atGate;
  const b = await commitImport({ sheetsApi: api, preview: await preview(ops(), 'w15-d-b'), fileInfo: { ...fileInfo, hash: '2'.repeat(64) }, now: later });
  assert.equal(b.importStatus, 'Completed');
  releaseC();
  const cResult = await c;
  assert.equal(cResult.alreadyCompleted, true);
  assert.equal(cResult.importStatus, 'Completed');
  assert.equal(api.data.Transactions.length, 2);
  assert.equal(api.data.ChangeLog.length, 2);
});

// ---- W21: пустая проигравшая строка W4 помечается Superseded ----

test('W21: обе вкладки зарегистрировались — после импорта победителя строка проигравшей Superseded со ссылкой на победителя', async () => {
  const api = memorySheets();
  const bothRegistered = gate();
  let registered = 0;
  const beforeAppend = { ImportLog: async () => { registered += 1; if (registered === 2) bothRegistered.open(); await bothRegistered.wait(); } };
  const [ra, rb] = await Promise.allSettled([
    commitImport({ sheetsApi: tabOf(api, { beforeAppend }), preview: await preview([row()], 'w21-a'), fileInfo, now: W4_NOW }),
    commitImport({ sheetsApi: tabOf(api, { beforeAppend }), preview: await preview([row()], 'w21-b'), fileInfo, now: W4_NOW }),
  ]);
  const [winnerLog, loserLog] = api.data.ImportLog;
  const won = winnerLog.ImportID === 'w21-a' ? ra : rb;
  assert.equal(won.status, 'fulfilled');
  assert.equal(won.value.supersededCount, 1);
  assert.equal(winnerLog.ImportStatus, 'Completed');
  assert.equal(loserLog.ImportStatus, 'Superseded');
  assert.equal(loserLog.Warnings, `Заменён импортом ${winnerLog.ImportID}`);
  assert.equal(api.data.Transactions.length, 1);
  // повторная загрузка того же файла: уже импортирован, ничего не пишет
  const before = api.writes.length;
  const again = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-c'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(again.importId, winnerLog.ImportID);
  assert.equal(api.writes.length, before);
});

test('W21: проигравшая строка, оставшаяся от старого сбоя, помечается при повторной загрузке уже импортированного файла', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-old'), fileInfo, now: W4_NOW });
  api.data.ImportLog.push({ ...structuredClone(api.data.ImportLog[0]), ImportID: 'w21-stale', ImportStatus: 'Processing', Warnings: '' });
  const again = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-new'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(api.data.ImportLog[1].ImportStatus, 'Superseded');
  assert.equal(api.data.Transactions.length, 1, 'операции не добавлены');
});

test('W21: строка с операциями или с меньшим номером строки не помечается; сбой пометки не меняет итог импорта', async () => {
  // строка с операциями под своим ImportID — это не пустой проигравший: W4 по-прежнему CONFLICT, ничего не помечено
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-x'), fileInfo, now: W4_NOW });
  api.data.ImportLog.push({ ...structuredClone(api.data.ImportLog[0]), ImportID: 'w21-y', ImportStatus: 'Processing' });
  api.data.Transactions.push({ ...structuredClone(api.data.Transactions[0]), TransactionID: 'tx-w21-y', ImportID: 'w21-y' });
  await assert.rejects(commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-z'), fileInfo, now: W4_NOW }), (error) => error.code === 'CONFLICT');
  assert.equal(api.data.ImportLog[1].ImportStatus, 'Processing');

  // пометка упала — импорт всё равно завершён, строка осталась Processing и не мешает следующей загрузке
  const api2 = memorySheets();
  const bothRegistered = gate();
  let registered = 0;
  const beforeAppend = { ImportLog: async () => { registered += 1; if (registered === 2) bothRegistered.open(); await bothRegistered.wait(); } };
  const failingMark = (tab) => ({ ...tab, updateImportLogStatus: (id, changes) => (changes.ImportStatus === 'Superseded' ? Promise.reject(Object.assign(new Error('503'), { code: 'UNKNOWN_WRITE_RESULT' })) : api2.updateImportLogStatus(id, changes)) });
  const results = await Promise.allSettled([
    commitImport({ sheetsApi: failingMark(tabOf(api2, { beforeAppend })), preview: await preview([row()], 'w21-p'), fileInfo, now: W4_NOW }),
    commitImport({ sheetsApi: failingMark(tabOf(api2, { beforeAppend })), preview: await preview([row()], 'w21-q'), fileInfo, now: W4_NOW }),
  ]);
  const won = results.find((r) => r.status === 'fulfilled');
  assert.equal(won.value.importStatus, 'Completed');
  assert.equal(won.value.supersededCount, 0);
  assert.equal(api2.data.ImportLog[1].ImportStatus, 'Processing');
  const again = await commitImport({ sheetsApi: api2, preview: await preview([row()], 'w21-r'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(api2.data.ImportLog[1].ImportStatus, 'Superseded', 'следующая загрузка доделывает пометку');
});

test('W21: строка Superseded среди строк файла не вызывает CONFLICT', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-s1'), fileInfo, now: W4_NOW });
  api.data.ImportLog.push({ ...structuredClone(api.data.ImportLog[0]), ImportID: 'w21-s2', ImportStatus: 'Superseded' });
  const again = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-s3'), fileInfo, now: W4_NOW });
  assert.equal(again.alreadyCompleted, true);
});

// ---- W22: при продолжении сверяется не только число строк, но и их состав ----

test('W22: одна строка удалена, другая скопирована вручную — число то же, но импорт остаётся Processing, UNKNOWN', async () => {
  const api = memorySheets();
  await w7Partial(api);
  const [first] = api.data.Transactions;
  api.data.Transactions.pop();
  api.data.Transactions.push(structuredClone(first));
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w22-a'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) }),
    (error) => error.code === 'UNKNOWN' && error.recoverable === false && /TransactionID повторяется/.test(error.message),
  );
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
});

test('W22: строка этого ImportID не из этой выписки (ID не совпадает, остальные совпадают) — UNKNOWN', async () => {
  const api = memorySheets();
  await w7Partial(api);
  api.data.Transactions[1].TransactionID = 'tx-foreign';
  await assert.rejects(
    commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w22-b'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) }),
    (error) => error.code === 'UNKNOWN' && /не относится к операциям этой выписки/.test(error.message),
  );
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Processing');
});

test('W22: строки записаны прежней версией (все ID другие) — продолжение по числу строк, с предупреждением', async () => {
  const api = memorySheets();
  await w7Partial(api);
  api.data.Transactions.forEach((tx, index) => { tx.TransactionID = `legacy-${index}`; });
  const result = await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w22-c'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  assert.equal(result.importedCount, 2);
  assert.match(api.data.ImportLog[0].Warnings, /записаны прежней версией приложения: при продолжении сверено только их количество/);
});

test('W22: обычное продолжение — состав совпал, Completed без предупреждения', async () => {
  const api = memorySheets();
  await w7Partial(api);
  const result = await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w22-d'), fileInfo, now: w7At(RESUME_GRACE_MS + 1000) });
  assert.equal(result.importStatus, 'Completed');
  assert.doesNotMatch(api.data.ImportLog[0].Warnings ?? '', /прежней версией/);
});

test('W21: строка победителя удалена вручную, осталась только Superseded — файл импортируется заново, а не CONFLICT', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-gone'), fileInfo, now: W4_NOW });
  api.data.ImportLog.push({ ...structuredClone(api.data.ImportLog[0]), ImportID: 'w21-sup', ImportStatus: 'Superseded' });
  // пользователь удалил импорт победителя целиком, чтобы загрузить файл заново
  api.data.ImportLog.shift();
  api.data.Transactions.length = 0;
  const result = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w21-anew'), fileInfo, now: W4_NOW });
  assert.equal(result.importStatus, 'Completed');
  assert.equal(result.importId, 'w21-anew');
  assert.equal(api.data.Transactions.length, 1);
  assert.equal(api.data.ImportLog[0].ImportStatus, 'Superseded', 'старую пометку не трогаем');
});

// QUEUE-13 (W30): after a cancel (ImportLog Cancelled, operations Archived) the file can be imported again.
function cancelInMemory(api, importId) {
  for (const log of api.data.ImportLog.filter((row) => row.ImportID === importId)) log.ImportStatus = 'Cancelled';
  for (const tx of api.data.Transactions.filter((row) => row.ImportID === importId)) tx.Status = 'Archived';
}

test('W30: тот же файл после отмены импортируется заново как новый импорт', async () => {
  const api = memorySheets();
  const first = await preview([row(), row({ description: 'Кафе' })], 'imp-cancelled');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  cancelInMemory(api, 'imp-cancelled');
  const again = await preview([row(), row({ description: 'Кафе' })], 'imp-again');
  const result = await commitImport({ sheetsApi: api, preview: again, fileInfo, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.alreadyCompleted, undefined);
  assert.equal(result.importId, 'imp-again');
  assert.equal(result.importedCount, 2);
  assert.equal(result.duplicateCount, 0);
  assert.equal(api.data.ImportLog.find((log) => log.ImportID === 'imp-again').ImportStatus, 'Completed');
  assert.equal(api.data.Transactions.filter((tx) => tx.ImportID === 'imp-again' && tx.Status === 'Confirmed').length, 2);
  assert.equal(api.data.ImportDuplicates.length, 0);
});

test('W30: операции отменённого импорта не делают новые операции дублями (пересекающийся файл)', async () => {
  const api = memorySheets();
  const first = await preview([row(), row({ description: 'Кафе' })], 'imp-old');
  await commitImport({ sheetsApi: api, preview: first, fileInfo, now: new Date('2026-12-09T10:00:00Z') });
  cancelInMemory(api, 'imp-old');
  const overlap = await preview([row(), row({ description: 'Кафе' }), row({ description: 'Аптека' })], 'imp-overlap');
  const result = await commitImport({ sheetsApi: api, preview: overlap, fileInfo: { ...fileInfo, hash: 'c'.repeat(64) }, now: new Date('2026-12-09T11:00:00Z') });
  assert.equal(result.importedCount, 3);
  assert.equal(result.duplicateCount, 0);
});

// QUEUE-16 (W45): операция, исключённая самим пользователем, не возвращается с другой выпиской.
const excludeByUser = (api, index) => {
  const tx = api.data.Transactions[index];
  tx.Status = 'Archived';
  api.data.ChangeLog.push({ ChangeID: `ex-${index}`, ChangeGroupID: 'g', TransactionID: tx.TransactionID, Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', ChangeType: 'Update', Reason: 'USER_EXCLUDED' });
};
const otherFile = { ...fileInfo, hash: 'c'.repeat(64) };

test('W45: исключённая вручную операция из другой выписки не записывается заново, остальные записываются', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '50,00' })], 'w45-a'), fileInfo, now: W4_NOW });
  excludeByUser(api, 0);
  const result = await commitImport({ sheetsApi: api, preview: await preview([row(), row({ amount: '70,00' })], 'w45-b'), fileInfo: otherFile, now: W4_NOW });
  assert.deepEqual([result.importedCount, result.duplicateCount], [1, 1]);
  assert.deepEqual(api.data.Transactions.filter((tx) => tx.ImportID === 'w45-b').map((tx) => tx.Amount), [7000]);
});

test('W45: две одинаковые операции, одна исключена — повторная выписка не добавляет ни одной', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row(), row()], 'w45-a'), fileInfo, now: W4_NOW });
  excludeByUser(api, 0);
  const result = await commitImport({ sheetsApi: api, preview: await preview([row(), row()], 'w45-b'), fileInfo: otherFile, now: W4_NOW });
  assert.deepEqual([result.importedCount, result.duplicateCount], [0, 2]);
});

test('W45: та же сумма и дата, другое описание — операция записывается и не считается парой исключённой', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w45-a'), fileInfo, now: W4_NOW });
  excludeByUser(api, 0);
  const result = await commitImport({ sheetsApi: api, preview: await preview([row({ description: 'Другое место' })], 'w45-b'), fileInfo: otherFile, now: W4_NOW });
  assert.deepEqual([result.importedCount, result.duplicateCount, result.possibleDuplicateCount], [1, 0, 0]);
});

test('W45: импорт с исключённой операцией отменён — файл загружается заново целиком', async () => {
  const api = memorySheets();
  await commitImport({ sheetsApi: api, preview: await preview([row()], 'w45-a'), fileInfo, now: W4_NOW });
  excludeByUser(api, 0);
  api.data.ImportLog[0].ImportStatus = 'Cancelled';
  const result = await commitImport({ sheetsApi: api, preview: await preview([row()], 'w45-b'), fileInfo, now: W4_NOW });
  assert.equal(result.importedCount, 1);
});

// Freedom: один PDF мультивалютной карты — два счёта, каждый записывается своим импортом.
async function multiPreview(importId) {
  const parsed = [
    row({ bank: 'Freedom', accountId: 'FR-KZT', description: 'Тенге', currency: 'KZT' }),
    row({ bank: 'Freedom', accountId: 'FR-USD', description: 'Доллары', currency: 'USD', amount: '2,00' }),
  ];
  const freedomInfo = { periodStart: '2026-12-01', periodEnd: '2026-12-31', accountNumber: 'FR-KZT', closingBalance: '900.00', parserVersion: 'freedom-supercard/1.1', cardMask: '*4110' };
  return buildPreviewFromParsed({
    parsed, info: freedomInfo, unmapped: [], warnings: [],
    expected: { unrecognizedRowCount: 0, reconciliationComplete: false },
    accounts: [
      { currency: 'KZT', accountNumber: 'FR-KZT', closingBalance: '900.00', expected: { unrecognizedRowCount: 0, reconciliationComplete: false } },
      { currency: 'USD', accountNumber: 'FR-USD', closingBalance: '7.00', expected: { unrecognizedRowCount: 0, reconciliationComplete: false } },
    ],
  }, { importId, idFactory });
}

test('Freedom: файл с двумя счетами — две записи ImportLog, у каждой свой счёт и остаток; повтор ничего не дублирует', async () => {
  const sheets = memorySheets();
  const p = await multiPreview('imp-multi');
  const result = await commitImport({ sheetsApi: sheets, preview: p, fileInfo });
  assert.equal(result.importStatus, 'CompletedWithWarnings');
  assert.equal(result.importedCount, 2);
  assert.equal(result.parts.length, 2);
  assert.deepEqual(sheets.data.ImportLog.map((r) => [r.Bank, r.AccountID, r.FileHash === fileInfo.hash, r.ParserVersion]), [['Freedom', 'FR-KZT', true, 'freedom-supercard/1.1;card=4110'], ['Freedom', 'FR-USD', true, 'freedom-supercard/1.1;card=4110']]);
  assert.deepEqual(sheets.data.Transactions.map((r) => [r.AccountID, r.Currency]), [['FR-KZT', 'KZT'], ['FR-USD', 'USD']]);
  const again = await commitImport({ sheetsApi: sheets, preview: await multiPreview('imp-multi-2'), fileInfo });
  assert.equal(again.alreadyCompleted, true);
  assert.equal(sheets.data.Transactions.length, 2);
});

test('Freedom: сбой на втором счёте — повтор дописывает только его', async () => {
  const sheets = memorySheets();
  const p = await multiPreview('imp-fail');
  const original = sheets.appendRowsBatch;
  let fail = true;
  sheets.appendRowsBatch = async (name, rows) => {
    if (fail && name === 'Transactions' && rows.some((r) => r.AccountID === 'FR-USD')) { const e = new Error('network'); e.code = 'NETWORK'; throw e; }
    return original.call(sheets, name, rows);
  };
  await assert.rejects(commitImport({ sheetsApi: sheets, preview: p, fileInfo }));
  assert.deepEqual(sheets.data.Transactions.map((r) => r.AccountID), ['FR-KZT']);
  fail = false;
  const result = await commitImport({ sheetsApi: sheets, preview: p, fileInfo });
  assert.equal(result.parts[0].alreadyCompleted, true);
  assert.deepEqual(sheets.data.Transactions.map((r) => r.AccountID).sort(), ['FR-KZT', 'FR-USD']);
});
