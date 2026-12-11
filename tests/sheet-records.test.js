import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHEET_SCHEMAS } from '../js/sheets-api.js';
import { findDuplicates } from '../js/duplicate-check.js';
import {
  toTransactionRow, toTransactionRows, fromTransactionRow, fromTransactionRows,
  toImportDuplicateRow, toImportDuplicateRows, toImportLogRow,
} from '../js/sheet-records.js';

const transaction = {
  transactionId: 'tx-1', sourceTransactionId: 'bank-1', date: '2026-12-01',
  time: '09:10:00', bank: 'Kaspi', accountId: 'acc-1', description: 'Shop',
  normalizedDescription: 'shop', merchant: 'Shop LLC', amountMinor: 12345,
  currency: 'KZT', direction: 'Debit', type: 'Expense', categoryId: 'cat-1',
  subcategoryId: 'sub-1', transferId: 'tr-1', relatedTransactionId: 'tx-2',
  fingerprint: 'f'.repeat(64), importId: 'imp-1', comment: 'note',
  status: 'Confirmed', createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:01:00.000Z', relationshipStatus: 'Unlinked',
};

test('Transactions: maps every camelCase field to its schema column', () => {
  const row = toTransactionRow(transaction);
  assert.deepEqual(Object.keys(row), [...SHEET_SCHEMAS.Transactions]);
  for (const [key, value] of Object.entries(transaction)) {
    const column = key.replace(/[A-Z]/g, (c) => c.toUpperCase()); // overwritten below by schema map
    const explicit = {
      transactionId:'TransactionID', sourceTransactionId:'SourceTransactionID', date:'Date',
      time:'Time', bank:'Bank', accountId:'AccountID', description:'Description',
      normalizedDescription:'NormalizedDescription', merchant:'Merchant', amountMinor:'Amount',
      currency:'Currency', direction:'Direction', type:'Type', categoryId:'CategoryID',
      subcategoryId:'SubcategoryID', transferId:'TransferID', relatedTransactionId:'RelatedTransactionID',
      fingerprint:'Fingerprint', importId:'ImportID', comment:'Comment', status:'Status',
      createdAt:'CreatedAt', updatedAt:'UpdatedAt', relationshipStatus:'RelationshipStatus',
    }[key];
    assert.equal(row[explicit], value, `${key} -> ${explicit}`);
  }
  assert.equal(row.Amount, 12345);
});

test('Transactions: empty optional fields are stored as empty cells and restored as null', () => {
  const empty = Object.fromEntries(Object.keys(transaction).map((key) => [key, null]));
  empty.transactionId = 'tx-empty'; empty.amountMinor = 0;
  const row = toTransactionRow(empty);
  for (const [column, value] of Object.entries(row)) {
    if (column !== 'TransactionID' && column !== 'Amount') assert.equal(value, null, column);
  }
  assert.deepEqual(fromTransactionRow(row), { ...empty, normalizedDescription: '' });
});

test('Transactions: round trip preserves every field and exact integer minor amount', () => {
  assert.deepEqual(fromTransactionRow(toTransactionRow(transaction)), transaction);
  assert.deepEqual(fromTransactionRows(toTransactionRows([transaction])), [transaction]);
  assert.throws(() => toTransactionRow({ ...transaction, amountMinor: 1.25 }), /safe integer/);
  assert.throws(() => fromTransactionRow({ ...toTransactionRow(transaction), Amount: '12.5' }), /safe integer/);
});

test('Transactions rows convert back to the existing format accepted by duplicate-check', () => {
  const existing = fromTransactionRow(toTransactionRow(transaction));
  const draft = {
    ...existing,
    draftId: 'draft-1',
    transactionId: undefined,
    importId: 'imp-new',
  };
  const [match] = findDuplicates([draft], [existing]);
  assert.equal(match.existingTransactionId, transaction.transactionId);
  assert.equal(match.matchMethod, 'Fingerprint');
});

const duplicate = {
  duplicateCheckId:'dup-1', importId:'imp-1', draftId:'draft-1',
  existingTransactionId:'tx-old', existingImportId:'imp-old', matchMethod:'Composite',
  matchScore:0.75, matchDetails:{ matched:['bank','amount'], descriptionSimilarity:0.5 },
  decision:'Pending', reviewedAt:null, comment:'',
};

test('ImportDuplicates: maps every field and serializes structured MatchDetails', () => {
  const row = toImportDuplicateRow(duplicate);
  assert.deepEqual(Object.keys(row), [...SHEET_SCHEMAS.ImportDuplicates]);
  for (const [key, value] of Object.entries(duplicate)) {
    const columns = {
      duplicateCheckId:'DuplicateCheckID', importId:'ImportID', draftId:'DraftID',
      existingTransactionId:'ExistingTransactionID', existingImportId:'ExistingImportID',
      matchMethod:'MatchMethod', matchScore:'MatchScore', matchDetails:'MatchDetails',
      decision:'Decision', reviewedAt:'ReviewedAt', comment:'Comment',
    };
    if (key === 'matchDetails') assert.deepEqual(JSON.parse(row[columns[key]]), value);
    else assert.equal(row[columns[key]], value, key);
  }
  assert.deepEqual(JSON.parse(row.MatchDetails), duplicate.matchDetails);
});

test('ImportDuplicates: empty values and batches', () => {
  const empty = Object.fromEntries(Object.keys(duplicate).map((key) => [key, null]));
  assert.deepEqual(toImportDuplicateRows([empty]), [toImportDuplicateRow(empty)]);
  const row = toImportDuplicateRow(empty);
  for (const column of SHEET_SCHEMAS.ImportDuplicates) assert.equal(row[column], null, column);
});

const importLog = {
  importId:'imp-1', bank:'Kaspi', accountId:'acc-1', filename:'statement.pdf',
  fileHash:'a'.repeat(64), fileSize:2048, importDate:'2026-12-01T10:00:00.000Z',
  periodStart:'2026-11-01', periodEnd:'2026-11-30', parserVersion:'1.0',
  schemaVersion:'1.3', expectedTransactionCount:12, recognizedTransactionCount:11,
  unrecognizedRowCount:1, totalDebit:10000, totalCredit:5000, statementTotal:5000,
  statementBalance:25000, balanceMismatch:0, importedCount:10, duplicateCount:1,
  errorCount:0, warningCount:1, importStatus:'CompletedWithWarnings',
  warnings:'one warning', createdAt:'2026-12-01T10:00:00.000Z',
};

test('ImportLog: maps every schema field from flat queue/import metadata', () => {
  const row = toImportLogRow(importLog);
  assert.deepEqual(Object.keys(row), [...SHEET_SCHEMAS.ImportLog]);
  const columns = {
    importId:'ImportID', bank:'Bank', accountId:'AccountID', filename:'Filename',
    fileHash:'FileHash', fileSize:'FileSize', importDate:'ImportDate', periodStart:'PeriodStart',
    periodEnd:'PeriodEnd', parserVersion:'ParserVersion', schemaVersion:'SchemaVersion',
    expectedTransactionCount:'ExpectedTransactionCount', recognizedTransactionCount:'RecognizedTransactionCount',
    unrecognizedRowCount:'UnrecognizedRowCount', totalDebit:'TotalDebit', totalCredit:'TotalCredit',
    statementTotal:'StatementTotal', statementBalance:'StatementBalance', balanceMismatch:'BalanceMismatch',
    importedCount:'ImportedCount', duplicateCount:'DuplicateCount', errorCount:'ErrorCount',
    warningCount:'WarningCount', importStatus:'ImportStatus', warnings:'Warnings', createdAt:'CreatedAt',
  };
  for (const [key, value] of Object.entries(importLog)) assert.equal(row[columns[key]], value, key);
});

test('ImportLog: composes prepareImport, confirmDrafts and metadata; missing fields stay empty', () => {
  const row = toImportLogRow({
    prepared: { importId:'imp-2', importStatus:'Draft', report:{ expectedTransactionCount:4, warnings:['A','B'] } },
    confirmed: { log:{ importId:'imp-2', importStatus:'Completed', importedCount:3, duplicateCount:1, errorCount:0, warningCount:2 } },
    metadata: { bank:'Kaspi', fileSize:100 },
  });
  assert.equal(row.ImportID, 'imp-2');
  assert.equal(row.Bank, 'Kaspi');
  assert.equal(row.FileSize, 100);
  assert.equal(row.ImportedCount, 3);
  assert.equal(row.ExpectedTransactionCount, 4);
  assert.equal(row.Warnings, 'A\nB');
  assert.equal(row.FileHash, null);
  assert.equal(row.StatementBalance, null);
  const emptyLog = toImportLogRow({});
  for (const column of SHEET_SCHEMAS.ImportLog) assert.equal(emptyLog[column], column === 'SchemaVersion' ? '1.3' : null, column);
});

test('all row converters reject malformed input and array arguments', () => {
  assert.throws(() => toTransactionRow(null), /object/);
  assert.throws(() => fromTransactionRow([]), /object/);
  assert.throws(() => toTransactionRows({}), /array/);
  assert.throws(() => toImportDuplicateRows({}), /array/);
  assert.throws(() => toImportLogRow(null), /object/);
});

test('ImportLog: totals are calculated from recognized operations; statement values remain separate', () => {
  const row = toImportLogRow({
    prepared: {
      importId: 'imp-totals',
      drafts: [{ bank: 'Kaspi', accountId: 'acc-1' }, { bank: 'Kaspi', accountId: 'acc-1' }],
      report: { totals: { count: 2, debit: 12500, credit: 8000, balanceMismatch: -300 }, checks: [] },
    },
    confirmed: { log: { importId: 'imp-totals', importStatus: 'Processing', importedCount: 2, duplicateCount: 0, errorCount: 0, warningCount: 0 } },
    metadata: { expected: { totalDebit: '130,00', totalCredit: '80,00', closingBalance: '500,00' }, statementTotal: 21000 },
  });
  assert.equal(row.TotalDebit, 12500);
  assert.equal(row.TotalCredit, 8000);
  assert.equal(row.BalanceMismatch, -300);
  assert.equal(row.StatementTotal, 21000);
  assert.equal(row.StatementBalance, 50000);
  assert.equal(row.Bank, 'Kaspi');
  assert.equal(row.AccountID, 'acc-1');
});
