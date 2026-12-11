/** Type conversion at the Google Sheets boundary. No network or UI dependencies. */

const BOOLEAN_FIELDS = new Set([
  'IsActive', 'RequiresReview',
]);
const NUMBER_FIELDS = new Set([
  'Amount', 'Limit', 'FileSize', 'ExpectedTransactionCount', 'BalanceMismatch',
  'RecognizedTransactionCount', 'UnrecognizedRowCount', 'TotalDebit',
  'TotalCredit', 'StatementTotal', 'StatementBalance', 'ImportedCount',
  'DuplicateCount', 'ErrorCount', 'WarningCount', 'MatchScore',
  'Priority', 'Confidence',
]);

const DATE_FIELDS = new Set([
  'Date', 'ImportDate', 'PeriodStart', 'PeriodEnd', 'CreatedAt',
  'UpdatedAt', 'ConfirmedAt', 'ChangedAt', 'ReviewedAt', 'LastSync',
]);

const EMPTY_PRIORITY_DEFAULT = 50;

export function coerceSheetValue(field, value, { sheetName = null } = {}) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    if (sheetName === 'Rules' && field === 'Priority') return EMPTY_PRIORITY_DEFAULT;
    return null;
  }

  if (DATE_FIELDS.has(field) && typeof value === 'number') {
    throw new TypeError(`Дата в поле ${field} должна быть строкой, а не числовым serial.`);
  }

  if (BOOLEAN_FIELDS.has(field)) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && (value === 1 || value === 0)) return value === 1;
    if (typeof value === 'string') {
      const normalized = value.trim().toUpperCase();
      if (normalized === 'TRUE') return true;
      if (normalized === 'FALSE' || normalized === '0') return false;
      if (normalized === '1') return true;
    }
    throw new TypeError(`Некорректное boolean-значение в поле ${field}.`);
  }

  if (NUMBER_FIELDS.has(field)) {
    let number = value;
    if (typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value.trim())) {
      number = Number(value.trim());
    }
    if (typeof number !== 'number' || !Number.isFinite(number) || !Number.isSafeInteger(number) && !['MatchScore', 'Confidence'].includes(field)) {
      throw new TypeError(`Некорректное числовое значение в поле ${field}.`);
    }
    if (['Amount', 'Limit', 'FileSize', 'ExpectedTransactionCount', 'RecognizedTransactionCount', 'UnrecognizedRowCount', 'TotalDebit', 'TotalCredit', 'StatementTotal', 'StatementBalance', 'ImportedCount', 'DuplicateCount', 'ErrorCount', 'WarningCount'].includes(field) && (!Number.isSafeInteger(number) || number < 0)) {
      throw new TypeError(`Поле ${field} должно быть неотрицательным целым безопасным числом.`);
    }
    if (['MatchScore', 'Confidence'].includes(field) && (number < 0 || number > 1)) {
      throw new TypeError(`Поле ${field} должно находиться в диапазоне от 0 до 1.`);
    }
    return number;
  }

  return typeof value === 'string' ? value : String(value);
}

export function mapSheetRow(sheetName, row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new TypeError('Строка Google Sheets должна быть объектом.');
  }
  return Object.fromEntries(Object.entries(row).map(([field, value]) => [
    field,
    coerceSheetValue(field, value, { sheetName }),
  ]));
}

export function mapSheetRows(sheetName, rows = []) {
  if (!Array.isArray(rows)) throw new TypeError('rows должен быть массивом.');
  return rows.map((row) => mapSheetRow(sheetName, row));
}
