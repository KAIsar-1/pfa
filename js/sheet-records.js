/**
 * Pure conversions between import-queue records and Google Sheets row objects.
 * No network, browser, or UI dependencies.
 */
import { SHEET_SCHEMAS, SCHEMA_VERSION } from './sheets-api.js';
import { parseMinor } from './normalizer.js';

const TRANSACTION_FIELDS = Object.freeze({
  transactionId: 'TransactionID',
  sourceTransactionId: 'SourceTransactionID',
  date: 'Date',
  time: 'Time',
  bank: 'Bank',
  accountId: 'AccountID',
  description: 'Description',
  normalizedDescription: 'NormalizedDescription',
  merchant: 'Merchant',
  amountMinor: 'Amount',
  currency: 'Currency',
  direction: 'Direction',
  type: 'Type',
  categoryId: 'CategoryID',
  subcategoryId: 'SubcategoryID',
  transferId: 'TransferID',
  relatedTransactionId: 'RelatedTransactionID',
  fingerprint: 'Fingerprint',
  importId: 'ImportID',
  comment: 'Comment',
  status: 'Status',
  createdAt: 'CreatedAt',
  updatedAt: 'UpdatedAt',
  relationshipStatus: 'RelationshipStatus',
});

const DUPLICATE_FIELDS = Object.freeze({
  duplicateCheckId: 'DuplicateCheckID',
  importId: 'ImportID',
  draftId: 'DraftID',
  existingTransactionId: 'ExistingTransactionID',
  existingImportId: 'ExistingImportID',
  matchMethod: 'MatchMethod',
  matchScore: 'MatchScore',
  matchDetails: 'MatchDetails',
  decision: 'Decision',
  reviewedAt: 'ReviewedAt',
  comment: 'Comment',
});

const IMPORT_LOG_FIELDS = Object.freeze({
  importId: 'ImportID',
  bank: 'Bank',
  accountId: 'AccountID',
  filename: 'Filename',
  fileHash: 'FileHash',
  fileSize: 'FileSize',
  importDate: 'ImportDate',
  periodStart: 'PeriodStart',
  periodEnd: 'PeriodEnd',
  parserVersion: 'ParserVersion',
  schemaVersion: 'SchemaVersion',
  expectedTransactionCount: 'ExpectedTransactionCount',
  recognizedTransactionCount: 'RecognizedTransactionCount',
  unrecognizedRowCount: 'UnrecognizedRowCount',
  totalDebit: 'TotalDebit',
  totalCredit: 'TotalCredit',
  statementTotal: 'StatementTotal',
  statementBalance: 'StatementBalance',
  balanceMismatch: 'BalanceMismatch',
  importedCount: 'ImportedCount',
  duplicateCount: 'DuplicateCount',
  errorCount: 'ErrorCount',
  warningCount: 'WarningCount',
  importStatus: 'ImportStatus',
  warnings: 'Warnings',
  createdAt: 'CreatedAt',
});

function assertRecord(record, name) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function encodeRecord(record, fields, sheetName) {
  assertRecord(record, sheetName);
  const headers = SHEET_SCHEMAS[sheetName];
  if (!headers) throw new TypeError(`Unknown sheet schema: ${sheetName}`);
  const row = {};
  for (const header of headers) row[header] = null;
  for (const [property, header] of Object.entries(fields)) {
    let value = record[property] ?? null;
    if (header === 'Amount' && value !== null) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('amountMinor must be a non-negative safe integer');
      }
    }
    if (header === 'MatchDetails' && value !== null && typeof value !== 'string') {
      value = JSON.stringify(value);
    }
    if (header === 'Warnings' && Array.isArray(value)) value = value.join('\n');
    row[header] = value;
  }
  return row;
}

function decodeRecord(row, fields, sheetName) {
  assertRecord(row, sheetName);
  const result = {};
  for (const [property, header] of Object.entries(fields)) {
    let value = row[header] ?? null;
    if (header === 'NormalizedDescription' && value === null) value = '';
    if (header === 'Amount' && value !== null) {
      if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) value = Number(value);
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('Transactions.Amount must be a non-negative safe integer');
      }
    }
    if (header === 'MatchDetails' && typeof value === 'string' && value !== '') {
      try { value = JSON.parse(value); } catch { /* preserve legacy plain text */ }
    }
    result[property] = value;
  }
  return result;
}

/** A confirmed import-queue transaction -> a Transactions row object. */
export function toTransactionRow(transaction) {
  return encodeRecord(transaction, TRANSACTION_FIELDS, 'Transactions');
}

/** Multiple confirmed transactions -> Transactions row objects. */
export function toTransactionRows(transactions) {
  if (!Array.isArray(transactions)) throw new TypeError('transactions must be an array');
  return transactions.map(toTransactionRow);
}

/** A duplicate-check record -> an ImportDuplicates row object. */
export function toImportDuplicateRow(duplicate) {
  return encodeRecord(duplicate, DUPLICATE_FIELDS, 'ImportDuplicates');
}

export function toImportDuplicateRows(duplicates) {
  if (!Array.isArray(duplicates)) throw new TypeError('duplicates must be an array');
  return duplicates.map(toImportDuplicateRow);
}

/**
 * Import-queue result -> ImportLog row.
 * Accepts either a flat record, or { prepared, confirmed, metadata } where
 * confirmed is the result of confirmDrafts and metadata contains PDF/statement data.
 */
export function toImportLogRow(input) {
  assertRecord(input, 'ImportLog input');
  const prepared = input.prepared ?? input;
  const confirmed = input.confirmed ?? input;
  const metadata = input.metadata ?? input;
  const report = prepared.report ?? input.report ?? {};
  const log = confirmed.log ?? input.log ?? {};
  const expected = metadata.expected ?? prepared.expected ?? {};
  const drafts = Array.isArray(prepared.drafts) ? prepared.drafts : [];
  const totals = report.totals ?? {};
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const toMinor = (value) => value == null ? null : (typeof value === 'number' ? value : parseMinor(value, { allowZero: true }));
  const flat = {
    ...metadata,
    ...prepared,
    ...log,
    importId: log.importId ?? prepared.importId ?? metadata.importId ?? null,
    bank: metadata.bank ?? drafts[0]?.bank ?? null,
    accountId: metadata.accountId ?? drafts[0]?.accountId ?? null,
    importDate: metadata.importDate ?? metadata.createdAt ?? prepared.createdAt ?? null,
    periodStart: metadata.periodStart ?? expected.periodStart ?? null,
    periodEnd: metadata.periodEnd ?? expected.periodEnd ?? null,
    parserVersion: metadata.parserVersion ?? null,
    schemaVersion: metadata.schemaVersion ?? SCHEMA_VERSION,
    expectedTransactionCount: metadata.expectedTransactionCount ?? expected.transactionCount ?? report.expectedTransactionCount ?? null,
    recognizedTransactionCount: totals.count ?? metadata.recognizedTransactionCount ?? (Array.isArray(prepared.drafts) ? drafts.length : null),
    unrecognizedRowCount: metadata.unrecognizedRowCount ?? expected.unrecognizedRowCount ?? (Array.isArray(prepared.rejected) ? prepared.rejected.length : Array.isArray(prepared.drafts) ? 0 : null),
    // Totals are calculated from recognized operations. Statement header values
    // are kept separately in StatementTotal / StatementBalance.
    totalDebit: totals.debit ?? metadata.totalDebit ?? null,
    totalCredit: totals.credit ?? metadata.totalCredit ?? null,
    statementTotal: toMinor(metadata.statementTotal ?? expected.statementTotal ?? null),
    statementBalance: toMinor(metadata.statementBalance ?? expected.statementBalance ?? expected.closingBalance ?? null),
    balanceMismatch: totals.balanceMismatch ?? metadata.balanceMismatch ?? null,
    importedCount: log.importedCount ?? metadata.importedCount ?? null,
    duplicateCount: log.duplicateCount ?? metadata.duplicateCount ?? null,
    errorCount: log.errorCount ?? metadata.errorCount ?? null,
    warningCount: log.warningCount ?? metadata.warningCount ?? (Array.isArray(report.checks) ? checks.filter((item) => item.severity === 'warning').length : null),
    importStatus: log.importStatus ?? prepared.importStatus ?? metadata.importStatus ?? null,
    warnings: metadata.warnings ?? report.warnings ?? (prepared.report ? checks.map((item) => item.message).filter(Boolean) : null),
    createdAt: metadata.createdAt ?? prepared.createdAt ?? null,
  };
  if (Array.isArray(flat.warnings)) flat.warnings = flat.warnings.join('\n');
  return encodeRecord(flat, IMPORT_LOG_FIELDS, 'ImportLog');
}

/** A Transactions sheet row -> existing format consumed by duplicate-check.js. */
export function fromTransactionRow(row) {
  return decodeRecord(row, TRANSACTION_FIELDS, 'Transactions');
}

export function fromTransactionRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array');
  return rows.map(fromTransactionRow);
}
