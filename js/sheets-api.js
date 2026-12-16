/** Google Sheets API adapter. fetch/token are injected; no UI/parser dependencies. */
import { coerceSheetValue, mapSheetRow } from './sheets-mapper.js';
import { isManualRow } from './cash-account.js';

export const SHEET_SCHEMAS = Object.freeze({
  Transactions: Object.freeze(['TransactionID','SourceTransactionID','Date','Time','Bank','AccountID','Description','NormalizedDescription','Merchant','Amount','Currency','Direction','Type','CategoryID','SubcategoryID','TransferID','RelatedTransactionID','Fingerprint','ImportID','Comment','Status','CreatedAt','UpdatedAt','RelationshipStatus']),
  ChangeLog: Object.freeze(['ChangeID','ChangeGroupID','EntityType','EntityID','TransactionID','Field','OldValue','NewValue','ChangeType','ChangedAt','ChangedBy','Source','RelatedEntityType','RelatedEntityID','Reason']),
  ImportLog: Object.freeze(['ImportID','Bank','AccountID','Filename','FileHash','FileSize','ImportDate','PeriodStart','PeriodEnd','ParserVersion','SchemaVersion','ExpectedTransactionCount','RecognizedTransactionCount','UnrecognizedRowCount','TotalDebit','TotalCredit','StatementTotal','StatementBalance','BalanceMismatch','ImportedCount','DuplicateCount','ErrorCount','WarningCount','ImportStatus','Warnings','CreatedAt']),
  ImportDuplicates: Object.freeze(['DuplicateCheckID','ImportID','DraftID','ExistingTransactionID','ExistingImportID','MatchMethod','MatchScore','MatchDetails','Decision','ReviewedAt','Comment']),
  Categories: Object.freeze(['CategoryID','Name','ParentCategoryID','Type','IsActive']),
  Accounts: Object.freeze(['AccountID','Bank','AccountName','Currency','IsActive','CreditLimit','InTotal']),
  Transfers: Object.freeze(['TransferID','FromTransactionID','ToTransactionID','Amount','Currency','Status','ConfirmedAt','ConfirmedBy','CreatedAt','UpdatedAt']),
  Budgets: Object.freeze(['BudgetID','Month','CategoryID','Limit','Currency','AccountID']),
  Rules: Object.freeze(['RuleID','MatchType','Field','Pattern','Direction','CategoryID','SubcategoryID','Priority','Confidence','RequiresReview','IsActive','CreatedBy','UpdatedAt','UpdatedBy']),
  Settings: Object.freeze(['SchemaVersion','ApplicationVersion','DefaultCurrency','LastSync','UserPreferences']),
});
export const SHEET_ORDER = Object.freeze(Object.keys(SHEET_SCHEMAS));
// QUEUE-20 (W64): последние столбцы, которых в таблицах прежних версий нет. Без них лист годен, значение читается пустым.
// 16.12.2026: Accounts.CreditLimit — кредитный лимит кредитки (тиыны), вводится в карточке счёта.
// Accounts.InTotal — входит ли счёт в общий остаток: пусто — по умолчанию (кредитка — нет, остальные — да).
const OPTIONAL_TAIL = Object.freeze({ Budgets: 1, Accounts: 2 });
export const SCHEMA_VERSION = '1.3';
const DEFAULT_BASE_URL = 'https://sheets.googleapis.com/v4';
const DEFAULT_SHEET_NAMES = new Set(['Sheet1', 'Лист1']);
const READ_RETRY_LIMIT = 3;
const BOOLEAN_COLUMNS = new Set(['IsActive', 'RequiresReview', 'InTotal']);
const DECIMAL_COLUMNS = new Set(['MatchScore', 'Confidence']);
const INTEGER_COLUMNS = new Set([
  'Amount', 'FileSize', 'ExpectedTransactionCount', 'RecognizedTransactionCount',
  'UnrecognizedRowCount', 'TotalDebit', 'TotalCredit', 'StatementTotal',
  'StatementBalance', 'BalanceMismatch', 'ImportedCount', 'DuplicateCount',
  'ErrorCount', 'WarningCount', 'Limit', 'Priority', 'CreditLimit',
]);

export class SheetsApiError extends Error {
  constructor(code, message, { status = null, details = null, retryAllowed = false } = {}) {
    super(message);
    this.name = 'SheetsApiError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryAllowed = retryAllowed;
  }
}

export function validateSheetHeaders(sheetName, actualHeaders) {
  const expected = SHEET_SCHEMAS[sheetName];
  if (!expected) return { ok: false, code: 'UNKNOWN_SHEET', expected: null, actual: actualHeaders ?? [] };
  const actual = Array.isArray(actualHeaders) ? actualHeaders : [];
  const required = expected.length - (OPTIONAL_TAIL[sheetName] ?? 0);
  const isBlank = (value) => value == null || value === '';
  const missing = expected.filter((header, index) => actual[index] !== header && !(index >= required && isBlank(actual[index])));
  const extra = actual.slice(expected.length).filter((value) => value !== '');
  return { ok: missing.length === 0 && extra.length === 0, code: missing.length || extra.length ? 'SCHEMA_MISMATCH' : null, expected: [...expected], actual: [...actual], missing, extra };
}
function columnName(index) {
  let n = index + 1; let result = '';
  while (n > 0) { const r = (n - 1) % 26; result = String.fromCharCode(65 + r) + result; n = Math.floor((n - 1) / 26); }
  return result;
}
function encodeRange(range) {
  const bang = range.indexOf('!');
  if (bang < 0) return encodeURIComponent(range);
  const sheet = range.slice(0, bang).replace(/^'|'$/g, '').replace(/'/g, "''");
  return `${encodeURIComponent(`'${sheet}'`)}!${encodeURIComponent(range.slice(bang + 1)).replace(/%3A/gi, ':')}`;
}
function normalizeCell(value) { return value == null ? '' : value; }
// Compare cell values in the same typed representation regardless of how a Sheets
// mock/provider serializes them (for example 125 vs "125", true vs "TRUE").
// Empty cells remain empty: Rules.Priority's read-time default must not turn a
// physically blank cell into a false write conflict.
function canonicalRowValues(sheetName, row) {
  const headers = SHEET_SCHEMAS[sheetName];
  const values = Array.isArray(row) ? row : headers.map((header) => row?.[header]);
  if (values.length !== headers.length) return null;
  return headers.map((header, index) => {
    const value = values[index];
    if (value == null || value === '') return '';
    return coerceSheetValue(header, value, { sheetName });
  });
}
function rowsEqual(sheetName, left, right) {
  const a = canonicalRowValues(sheetName, left);
  const b = canonicalRowValues(sheetName, right);
  return a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);
}
function isBlankGrid(values) { return !Array.isArray(values) || !values.some((row) => Array.isArray(row) && row.some((cell) => cell !== '' && cell !== null && cell !== undefined)); }
function safeHttpError(status) {
  if (status === 401) return new SheetsApiError('AUTH_REQUIRED', 'Сессия Google истекла. Повторно авторизуйтесь; запись не повторялась.', { status });
  if (status === 403) return new SheetsApiError('ACCESS_DENIED', 'Нет прав на выбранную Google-таблицу или отсутствует необходимое разрешение. Проверьте аккаунт Google и права редактора.', { status });
  if (status === 404) return new SheetsApiError('SPREADSHEET_NOT_FOUND', 'Google-таблица не найдена или недоступна по указанному ID.', { status });
  if (status === 429) return new SheetsApiError('RATE_LIMITED', 'Google Sheets ограничил запросы. Запись автоматически не повторяется.', { status, retryAllowed: false });
  // W20: 5xx on a read means Google is temporarily unavailable; nothing was written by this request.
  if (status >= 500) return new SheetsApiError('SERVICE_UNAVAILABLE', `Сервис Google временно недоступен (HTTP ${status}).`, { status });
  return new SheetsApiError('HTTP_ERROR', `Google Sheets API вернул HTTP ${status}. Подробности ответа скрыты.`, { status });
}
function isUnknownWrite(error) { return error?.code === 'UNKNOWN_WRITE_RESULT'; }

export function createSheetsApi({
  spreadsheetId, getAccessToken, fetchImpl, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  baseUrl = DEFAULT_BASE_URL, now = () => new Date().toISOString(), timeoutMs = 15000,
} = {}) {
  if (typeof spreadsheetId !== 'string' || !spreadsheetId) throw new TypeError('spreadsheetId is required');
  if (typeof getAccessToken !== 'function') throw new TypeError('getAccessToken must be a function');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const root = `${baseUrl.replace(/\/$/, '')}/spreadsheets/${encodeURIComponent(spreadsheetId)}`;
  let writeQueue = Promise.resolve();
  // W19: sheet IDs for appendCells. Read once per client; reset when initialization changes sheets.
  let sheetIdCache = null;
  async function sheetIdOf(sheetName) {
    if (!sheetIdCache?.has(sheetName)) {
      const metadata = await spreadsheetMetadata();
      sheetIdCache = new Map((metadata.sheets ?? []).map((sheet) => [sheet.properties?.title, sheet.properties?.sheetId]));
    }
    const sheetId = sheetIdCache.get(sheetName);
    if (!Number.isInteger(sheetId)) throw new SheetsApiError('UNKNOWN_SHEET', `Лист ${sheetName} не найден в таблице.`);
    return sheetId;
  }
  // RAW semantics for appendCells: strings stay literal text (never formulas or parsed dates),
  // numbers and booleans stay native, an empty value leaves the cell empty.
  const toCellData = (value) => {
    if (value === '' || value == null) return {};
    if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
    if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
    return { userEnteredValue: { stringValue: String(value) } };
  };

  async function request(url, { method = 'GET', body, readOnly = method === 'GET' } = {}) {
    let attempt = 0;
    while (true) {
      // Token-provider failures are authentication failures, not transport/write failures.
      // Keep them outside the fetch error classifier and preserve the original error.
      const accessToken = await getAccessToken();
      if (typeof accessToken !== 'string' || !accessToken.trim()) {
        throw new SheetsApiError('AUTH_REQUIRED', 'Не удалось получить действующий токен Google. Повторно авторизуйтесь.');
      }
      const controller = new AbortController();
      let timeout;
      try {
        // The deadline covers both receiving response headers and consuming the
        // response body. Clearing it after fetch() alone leaves response.json()
        // able to hang forever on a stalled body stream.
        const responseAndPayload = (async () => {
          const response = await fetchImpl(url, {
            method,
            headers: { Authorization: `Bearer ${accessToken}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: controller.signal,
          });
          let payload = null;
          if (response.status !== 204) {
            try {
              payload = await response.json();
            } catch (error) {
              // A timeout aborts the whole request, including body consumption;
              // do not swallow that abort as an ordinary malformed JSON body.
              if (controller.signal.aborted) throw error;
              payload = null;
            }
          }
          return { response, payload };
        })();
        const timedOut = new Promise((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            reject(new Error('timeout'));
          }, timeoutMs);
        });
        const { response, payload } = await Promise.race([responseAndPayload, timedOut]);
        clearTimeout(timeout);
        if (response.ok) return payload ?? {};
        if (!readOnly && response.status >= 500) {
          throw new SheetsApiError('UNKNOWN_WRITE_RESULT', 'Сервер вернул ошибку после запроса записи. Результат неизвестен; требуется сверка по UUID.');
        }
        const error = safeHttpError(response.status);
        if (readOnly && response.status === 429 && attempt < READ_RETRY_LIMIT - 1) {
          await sleep(250 * (2 ** attempt)); attempt += 1; continue;
        }
        throw error;
      } catch (error) {
        clearTimeout(timeout);
        if (error instanceof SheetsApiError) throw error;
        throw new SheetsApiError(readOnly ? 'NETWORK_TIMEOUT_OR_ERROR' : 'UNKNOWN_WRITE_RESULT', readOnly
          ? 'Не удалось прочитать Google Sheets: сеть недоступна или истёк таймаут.'
          : 'Результат записи неизвестен из-за сетевой ошибки или таймаута. Перед любым повтором требуется сверка по UUID.');
      }
    }
  }
  async function readValues(range) {
    const query = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE' });
    return request(`${root}/values/${encodeRange(range)}?${query}`, { method: 'GET', readOnly: true });
  }
  async function readValuesBatch(ranges) {
    const query = new URLSearchParams();
    for (const range of ranges) query.append('ranges', range);
    query.set('valueRenderOption', 'UNFORMATTED_VALUE');
    return request(`${root}/values:batchGet?${query}`, { method: 'GET', readOnly: true });
  }
  function toRowValues(sheetName, row) {
    const headers = SHEET_SCHEMAS[sheetName];
    if (!headers) throw new SheetsApiError('UNKNOWN_SHEET', `Неизвестный лист: ${sheetName}`);
    if (!Array.isArray(row) && (!row || typeof row !== 'object')) {
      throw new SheetsApiError('INVALID_ROW', `${sheetName}: строка должна быть объектом или массивом значений.`);
    }
    if (Array.isArray(row) && row.length !== headers.length) {
      throw new SheetsApiError('INVALID_ROW', `${sheetName}: ожидалось ${headers.length} колонок, получено ${row.length}.`);
    }
    if (!Array.isArray(row)) {
      const unknown = Object.keys(row).filter((key) => !headers.includes(key));
      if (unknown.length) throw new SheetsApiError('UNKNOWN_COLUMNS', `Неизвестные колонки ${sheetName}: ${unknown.join(', ')}.`);
    }
    return headers.map((header, index) => {
      const value = normalizeCell(Array.isArray(row) ? row[index] : row[header]);
      try {
        // Validate/coerce at the API boundary before any request can be sent.
        // Boolean values stay native booleans with valueInputOption=RAW.
        return value === '' ? '' : coerceSheetValue(header, value, { sheetName });
      } catch (error) {
        throw new SheetsApiError('INVALID_ROW', `${sheetName}.${header}: ${error.message || 'некорректное значение'}`, {
          details: { sheetName, column: header },
        });
      }
    });
  }
  async function readSheet(sheetName, { range = null } = {}) {
    const headersExpected = SHEET_SCHEMAS[sheetName];
    if (!headersExpected) throw new SheetsApiError('UNKNOWN_SHEET', `Неизвестный лист: ${sheetName}`);
    const result = await readValues(range ?? `${sheetName}!A1:${columnName(headersExpected.length - 1)}`);
    const grid = Array.isArray(result.values) ? result.values : [];
    const headers = grid[0] ?? [];
    const schema = validateSheetHeaders(sheetName, headers);
    if (!grid.length || !schema.ok) throw new SheetsApiError('SCHEMA_MISMATCH', `Заголовки листа ${sheetName} не соответствуют контракту. Запись заблокирована.`, { details: { code: schema.code, missing: schema.missing, extra: schema.extra } });
    const isBlankCell = (cell) => cell == null || (typeof cell === 'string' && cell.trim() === '');
    const rows = [];
    grid.slice(1).forEach((cells, index) => {
      // W11: a fully blank row (cleared by hand) is not a record. It is skipped; the other rows keep
      // their real rowNumber, which updates by row number rely on.
      if (!Array.isArray(cells) || cells.every(isBlankCell)) return;
      const raw = {};
      headersExpected.forEach((header, columnIndex) => { raw[header] = cells[columnIndex] ?? ''; });
      let mapped;
      try { mapped = mapSheetRow(sheetName, raw); } catch (error) {
        // W20: the sheet, row and column name (never the cell value) let the user find the cell.
        const field = headersExpected.find((header) => { try { coerceSheetValue(header, raw[header], { sheetName }); return false; } catch { return true; } }) ?? null;
        throw new SheetsApiError('INVALID_SHEET_VALUE', `Лист ${sheetName}, строка ${index + 2}: ${error.message || 'некорректное значение'}`, { details: { sheetName, rowNumber: index + 2, field } });
      }
      rows.push({ rowNumber: index + 2, values: mapped, rawValues: raw });
    });
    return { sheetName, headers: [...headers], rows, values: grid };
  }

  async function appendRowsBatch(sheetName, rows) {
    const headers = SHEET_SCHEMAS[sheetName];
    if (!headers) throw new SheetsApiError('UNKNOWN_SHEET', `Неизвестный лист: ${sheetName}`);
    if (!Array.isArray(rows) || rows.length === 0) throw new SheetsApiError('EMPTY_BATCH', 'Пакет строк для добавления пуст.');
    const values = rows.map((row) => toRowValues(sheetName, row));
    const keyColumn = headers[0];
    const keys = rows.map((row, index) => String(Array.isArray(row) ? row[0] ?? '' : row?.[keyColumn] ?? ''));
    if (keys.some((key) => !key)) throw new SheetsApiError('INVALID_KEY', `Каждая добавляемая строка должна содержать ${keyColumn}.`);
    if (new Set(keys).size !== keys.length) throw new SheetsApiError('DUPLICATE_KEY', `Пакет содержит повторяющийся ключ ${keyColumn}.`);
    // W19: values.append picks the "table" to extend by itself. With a blank row and a column that is
    // empty in every data row (Comment) it extended the block to the right and wrote rows from column U.
    // appendCells always adds rows after the last row with data in the sheet, starting at column A.
    const url = `${root}:batchUpdate`;
    const verifyBatch = async (current) => {
      const matches = keys.map((key) => current.rows.filter(({ values: value }) => String(value[keyColumn] ?? '') === key));
      return matches.every((found, index) => found.length === 1 &&
        rowsEqual(sheetName, found[0].rawValues, values[index]));
    };
    const execute = async () => {
      const existing = await readSheet(sheetName);
      const existingKeys = existing.rows.map(({ values: value }) => String(value[keyColumn] ?? ''));
      const duplicates = keys.filter((key) => existingKeys.includes(key));
      if (duplicates.length) throw new SheetsApiError('DUPLICATE_KEY', `Ключ ${keyColumn} уже существует. Дублирующие строки не добавлены.`, { details: { duplicateCount: duplicates.length } });
      try {
        const sheetId = await sheetIdOf(sheetName);
        await request(url, { method: 'POST', readOnly: false, body: { requests: [{ appendCells: { sheetId, rows: values.map((row) => ({ values: row.map(toCellData) })), fields: 'userEnteredValue' } }] } });
        let verified;
        try { verified = await readSheet(sheetName); } catch {
          throw new SheetsApiError('APPEND_VERIFICATION_UNKNOWN', 'Пакет отправлен; результат записи неизвестен, контрольное чтение не удалось. Не повторяйте запись до сверки по UUID.', { details: { writeOutcome: 'UNKNOWN', verificationErrorCode: 'READ_FAILED' } });
        }
        if (!await verifyBatch(verified)) throw new SheetsApiError('APPEND_POST_WRITE_CONFLICT', 'После добавления ключи или значения не прошли контрольную проверку. Автоматическая перезапись запрещена.');
        return { ok: true, sheetName, appendedRows: rows.length, updatedRange: null, recoveredAfterUnknownResult: false };
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
        let current;
        try {
          current = await readSheet(sheetName);
        } catch (verificationError) {
          throw new SheetsApiError('APPEND_VERIFICATION_UNKNOWN', 'Пакет отправлен; результат записи неизвестен, контрольное чтение после сбоя записи также не удалось. Не повторяйте запись до ручной сверки по UUID.', {
            details: { writeOutcome: 'UNKNOWN', verificationErrorCode: verificationError?.code ?? 'READ_FAILED' },
          });
        }
        if (await verifyBatch(current)) return { ok: true, sheetName, appendedRows: rows.length, updatedRange: null, recoveredAfterUnknownResult: true };
        throw new SheetsApiError('WRITE_RESULT_CONFLICT', 'После неизвестного результата записи состояние не совпало с отправленным пакетом. Автоматический повтор запрещён.', { details: { requestedCount: keys.length, writeOutcome: 'UNKNOWN' } });
      }
    };
    const result = writeQueue.then(execute, execute); writeQueue = result.then(() => undefined, () => undefined); return result;
  }

  // A key or version mismatch stops the write; no automatic overwrite or merge is attempted.
  async function updateRowOptimistic(sheetName, { keyColumn, keyValue, expectedUpdatedAt, changes, openedRecord = null } = {}) {
    const headers = SHEET_SCHEMAS[sheetName];
    if (!headers) throw new SheetsApiError('UNKNOWN_SHEET', `Неизвестный лист: ${sheetName}`);
    if (!headers.includes('UpdatedAt')) throw new SheetsApiError('UNSUPPORTED_CONCURRENCY', `${sheetName} не содержит UpdatedAt.`);
    if (!keyColumn || !headers.includes(keyColumn) || keyValue == null) throw new SheetsApiError('INVALID_KEY', 'Нужны корректные keyColumn и keyValue.');
    if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new SheetsApiError('EXPECTED_VERSION_REQUIRED', 'Требуется expectedUpdatedAt из открытой записи.');
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new SheetsApiError('INVALID_CHANGES', 'changes должен быть объектом.');
    const unknown = Object.keys(changes).filter((key) => !headers.includes(key));
    if (unknown.length) throw new SheetsApiError('UNKNOWN_COLUMNS', `Неизвестные колонки: ${unknown.join(', ')}.`);
    const immutableKeyColumn = headers[0];
    if (Object.hasOwn(changes, immutableKeyColumn)) {
      throw new SheetsApiError('IMMUTABLE_KEY', `Ключевая колонка ${immutableKeyColumn} не может быть изменена через updateRowOptimistic.`);
    }
    if (keyColumn !== immutableKeyColumn && Object.hasOwn(changes, keyColumn)) {
      throw new SheetsApiError('IMMUTABLE_KEY', `Колонка поиска ${keyColumn} не может быть изменена через updateRowOptimistic.`);
    }
    if (openedRecord && String(openedRecord[keyColumn]) !== String(keyValue)) throw new SheetsApiError('OPENED_RECORD_MISMATCH', 'Открытая запись не соответствует ключу обновления.');
    if (openedRecord && String(openedRecord.UpdatedAt ?? '') !== expectedUpdatedAt) throw new SheetsApiError('OPENED_VERSION_MISMATCH', 'expectedUpdatedAt не совпадает с версией переданной открытой записи.');

    const execute = async () => {
      const initial = await readSheet(sheetName);
      const initialMatches = initial.rows.filter(({ values }) => String(values[keyColumn]) === String(keyValue));
      if (initialMatches.length !== 1) throw new SheetsApiError(initialMatches.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', `Ключ ${keyColumn} должен встречаться ровно один раз.`);
      const initialMatch = initialMatches[0];
      if (String(initialMatch.values.UpdatedAt ?? '') !== expectedUpdatedAt) throw new SheetsApiError('VERSION_CONFLICT', 'Запись изменилась после открытия. Сохранение остановлено.', { details: { expectedUpdatedAt, currentUpdatedAt: initialMatch.values.UpdatedAt ?? '', opened: openedRecord ? { UpdatedAt: openedRecord.UpdatedAt } : null, current: { UpdatedAt: initialMatch.values.UpdatedAt ?? '' } } });

      // Re-read immediately before PUT. A changed row index means a row was inserted/deleted/sorted.
      const preflight = await readSheet(sheetName);
      const preflightMatches = preflight.rows.filter(({ values }) => String(values[keyColumn]) === String(keyValue));
      if (preflightMatches.length !== 1) throw new SheetsApiError('ROW_IDENTITY_CONFLICT', 'Перед записью ключ строки отсутствует или не уникален. Запись остановлена.');
      const current = preflightMatches[0];
      if (String(current.values.UpdatedAt ?? '') !== expectedUpdatedAt) throw new SheetsApiError('VERSION_CONFLICT', 'Запись изменилась перед сохранением. Сохранение остановлено.', { details: { expectedUpdatedAt, currentUpdatedAt: current.values.UpdatedAt ?? '', opened: openedRecord ? { UpdatedAt: openedRecord.UpdatedAt } : null, current: { UpdatedAt: current.values.UpdatedAt ?? '' } } });
      if (current.rowNumber !== initialMatch.rowNumber) throw new SheetsApiError('ROW_MOVED_CONFLICT', 'Строки листа сместились после чтения. Запись по прежнему номеру строки запрещена; повторно откройте запись.');

      // Preserve raw cell representations (notably blank Rules.Priority) across an unrelated update.
      const nextRaw = { ...current.rawValues, ...changes, UpdatedAt: changes.UpdatedAt ?? now() };
      const rowValues = toRowValues(sheetName, nextRaw);
      const url = `${root}/values/${encodeRange(`${sheetName}!A${current.rowNumber}:${columnName(headers.length - 1)}${current.rowNumber}`)}?valueInputOption=RAW`;
      try {
        await request(url, { method: 'PUT', readOnly: false, body: { majorDimension: 'ROWS', values: [rowValues] } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
        let reconciled;
        try {
          reconciled = await readSheet(sheetName);
        } catch (verificationError) {
          throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменение отправлено; результат записи неизвестен, контрольное чтение после сбоя записи также не удалось. Не повторяйте изменение до ручной сверки по ключу.', {
            details: { writeOutcome: 'UNKNOWN', verificationErrorCode: verificationError?.code ?? 'READ_FAILED' },
          });
        }
        const found = reconciled.rows.filter(({ values }) => String(values[keyColumn]) === String(keyValue));
        if (found.length === 1 && rowsEqual(sheetName, found[0].rawValues, rowValues)) return { ok: true, updated: found[0].values, recoveredAfterUnknownResult: true };
        throw new SheetsApiError('WRITE_RESULT_CONFLICT', 'После неизвестного результата запись не подтверждена точным чтением по UUID. Требуется ручная сверка.', { details: { matchingRows: found.length, writeOutcome: 'UNKNOWN' } });
      }
      let verified;
      try {
        verified = await readSheet(sheetName);
      } catch (verificationError) {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменение отправлено; результат записи неизвестен, контрольное чтение после успешного ответа PUT не удалось. Не повторяйте изменение до ручной сверки по ключу.', {
          details: { writeOutcome: 'UNKNOWN', verificationErrorCode: verificationError?.code ?? 'READ_FAILED' },
        });
      }
      const saved = verified.rows.filter(({ values }) => String(values[keyColumn]) === String(keyValue));
      if (saved.length !== 1 || !rowsEqual(sheetName, saved[0]?.rawValues ?? {}, rowValues)) {
        throw new SheetsApiError('POST_WRITE_CONFLICT', 'Контрольное чтение выявило конфликт ключа или значений. Автоматическая перезапись запрещена.', { details: { matchingRows: saved.length } });
      }
      return { ok: true, updated: { ...saved[0].values }, recoveredAfterUnknownResult: false };
    };
    const result = writeQueue.then(execute, execute); writeQueue = result.then(() => undefined, () => undefined); return result;
  }

  // ImportLog has no UpdatedAt column. This narrowly-scoped method performs
  // the single Processing -> final-status transition without changing the
  // generic optimistic-update contract used by other sheets.
  async function updateImportLogStatus(importId, changes) {
    return transitionImportLog(importId, changes, {
      from: ['Processing'],
      to: ['Completed', 'CompletedWithWarnings', 'Superseded'],
      invalidStatusMessage: 'Итоговый ImportStatus должен быть Completed, CompletedWithWarnings или Superseded.',
    });
  }

  // QUEUE-13 (W28): a finished import is cancelled: Completed / CompletedWithWarnings -> Cancelled.
  // Its operations are archived before this step (archiveImportTransactions); nothing is deleted.
  async function cancelImportLog(importId, { warnings = '' } = {}) {
    return transitionImportLog(importId, { ImportStatus: 'Cancelled', Warnings: warnings }, {
      from: ['Completed', 'CompletedWithWarnings'],
      to: ['Cancelled'],
      invalidStatusMessage: 'Недопустимый статус отмены.',
    });
  }

  async function transitionImportLog(importId, changes, { from, to, invalidStatusMessage }) {
    if (typeof importId !== 'string' || !importId.trim()) {
      throw new SheetsApiError('INVALID_KEY', 'Требуется ImportID для обновления ImportLog.');
    }
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new SheetsApiError('INVALID_CHANGES', 'Изменения ImportLog должны быть объектом.');
    }
    const allowed = new Set(['ImportStatus', 'ImportedCount', 'DuplicateCount', 'ErrorCount', 'WarningCount', 'Warnings']);
    const unknown = Object.keys(changes).filter((key) => !allowed.has(key));
    if (unknown.length) throw new SheetsApiError('INVALID_IMPORT_LOG_FIELDS', 'Разрешено обновлять только статус и итоговые поля ImportLog.');
    // W21: Superseded marks an empty W4 loser row of the same file; it is set by the winner only.
    if (!to.includes(changes.ImportStatus)) {
      throw new SheetsApiError('INVALID_IMPORT_STATUS', invalidStatusMessage);
    }
    for (const field of ['ImportedCount', 'DuplicateCount', 'ErrorCount', 'WarningCount']) {
      if (Object.hasOwn(changes, field) && (!Number.isSafeInteger(changes[field]) || changes[field] < 0)) {
        throw new SheetsApiError('INVALID_IMPORT_LOG_VALUE', `${field} должен быть неотрицательным целым числом.`);
      }
    }
    if (Object.hasOwn(changes, 'Warnings') && typeof changes.Warnings !== 'string') {
      throw new SheetsApiError('INVALID_IMPORT_LOG_VALUE', 'Warnings должен быть строкой.');
    }
    const execute = async () => {
      const before = await readSheet('ImportLog');
      const matches = before.rows.filter(({ values }) => String(values.ImportID ?? '') === importId);
      if (matches.length !== 1) {
        throw new SheetsApiError(matches.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', 'ImportID должен встречаться в ImportLog ровно один раз.');
      }
      const initialMatch = matches[0];
      if (!from.includes(initialMatch.values.ImportStatus)) {
        throw new SheetsApiError('IMPORT_STATUS_CONFLICT', `ImportLog можно изменить только из состояния ${from.join(' или ')}.`);
      }

      // Re-read immediately before PUT and resolve the row again by ImportID.
      // A moved row must never be updated using the stale A1 row number.
      const preflight = await readSheet('ImportLog');
      const preflightMatches = preflight.rows.filter(({ values }) => String(values.ImportID ?? '') === importId);
      if (preflightMatches.length !== 1) {
        throw new SheetsApiError('IMPORT_LOG_ROW_IDENTITY_CONFLICT', 'Перед записью ImportID отсутствует или не уникален. Обновление остановлено.');
      }
      const current = preflightMatches[0];
      if (current.rowNumber !== initialMatch.rowNumber) {
        throw new SheetsApiError('IMPORT_LOG_ROW_MOVED_CONFLICT', 'Строка ImportLog сместилась после чтения. Запись по прежнему номеру строки запрещена.');
      }
      if (!from.includes(current.values.ImportStatus)) {
        throw new SheetsApiError('IMPORT_STATUS_CONFLICT', `ImportLog изменился перед записью; ожидается ${from.join(' или ')}.`);
      }
      const nextRaw = { ...current.rawValues };
      for (const [key, value] of Object.entries(changes)) nextRaw[key] = value;
      const rowValues = toRowValues('ImportLog', nextRaw);
      const url = `${root}/values/${encodeRange(`ImportLog!A${current.rowNumber}:${columnName(SHEET_SCHEMAS.ImportLog.length - 1)}${current.rowNumber}`)}?valueInputOption=RAW`;
      let unknownWriteResult = false;
      try {
        await request(url, { method: 'PUT', readOnly: false, body: { majorDimension: 'ROWS', values: [rowValues] } });
      } catch (error) {
        if (error?.code !== 'UNKNOWN_WRITE_RESULT') throw error;
        unknownWriteResult = true;
      }
      let after;
      try {
        after = await readSheet('ImportLog');
      } catch {
        throw new SheetsApiError('IMPORT_LOG_VERIFICATION_UNKNOWN', 'Не удалось проверить результат обновления ImportLog. Не повторяйте запись до ручной сверки.');
      }
      const verified = after.rows.filter(({ values }) => String(values.ImportID ?? '') === importId);
      if (verified.length !== 1 || !rowsEqual('ImportLog', verified[0]?.rawValues ?? {}, rowValues)) {
        throw new SheetsApiError('IMPORT_LOG_POST_WRITE_CONFLICT', 'Контрольное чтение ImportLog выявило расхождение. Автоматический повтор запрещён.');
      }
      return { ok: true, updated: { ...verified[0].values }, recoveredAfterUnknownResult: unknownWriteResult };
    };
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  // W17: ImportDuplicates has no UpdatedAt. This narrowly-scoped method records the user's decision on one
  // pair: only Pending -> Duplicate/NotDuplicate; the same decision again is a no-op (a retry after a lost
  // response). The row is found by DuplicateCheckID twice, written by row number and verified by key read.
  async function updateDuplicateDecision(duplicateCheckId, { decision, reviewedAt } = {}) {
    if (typeof duplicateCheckId !== 'string' || !duplicateCheckId.trim()) {
      throw new SheetsApiError('INVALID_KEY', 'Требуется DuplicateCheckID для обновления ImportDuplicates.');
    }
    if (!['Duplicate', 'NotDuplicate'].includes(decision)) {
      throw new SheetsApiError('INVALID_DECISION', 'Решение должно быть Duplicate или NotDuplicate.');
    }
    if (typeof reviewedAt !== 'string' || !reviewedAt) {
      throw new SheetsApiError('INVALID_DECISION', 'Требуется ReviewedAt.');
    }
    const find = (sheet) => sheet.rows.filter(({ values }) => String(values.DuplicateCheckID ?? '') === duplicateCheckId);
    const execute = async () => {
      const matches = find(await readSheet('ImportDuplicates'));
      if (matches.length !== 1) {
        throw new SheetsApiError(matches.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', 'DuplicateCheckID должен встречаться в ImportDuplicates ровно один раз.');
      }
      const initialMatch = matches[0];
      if (initialMatch.values.Decision === decision) return { ok: true, updated: { ...initialMatch.values }, alreadyDecided: true };
      if (initialMatch.values.Decision !== 'Pending') {
        throw new SheetsApiError('DECISION_CONFLICT', 'По этой паре уже принято другое решение.');
      }
      const preflightMatches = find(await readSheet('ImportDuplicates'));
      if (preflightMatches.length !== 1) {
        throw new SheetsApiError('ROW_IDENTITY_CONFLICT', 'Перед записью DuplicateCheckID отсутствует или не уникален. Обновление остановлено.');
      }
      const current = preflightMatches[0];
      if (current.rowNumber !== initialMatch.rowNumber) {
        throw new SheetsApiError('ROW_MOVED_CONFLICT', 'Строка ImportDuplicates сместилась после чтения. Запись по прежнему номеру строки запрещена.');
      }
      if (current.values.Decision !== 'Pending') throw new SheetsApiError('DECISION_CONFLICT', 'Решение по паре изменилось перед записью.');
      const rowValues = toRowValues('ImportDuplicates', { ...current.rawValues, Decision: decision, ReviewedAt: reviewedAt });
      const url = `${root}/values/${encodeRange(`ImportDuplicates!A${current.rowNumber}:${columnName(SHEET_SCHEMAS.ImportDuplicates.length - 1)}${current.rowNumber}`)}?valueInputOption=RAW`;
      let unknownWriteResult = false;
      try {
        await request(url, { method: 'PUT', readOnly: false, body: { majorDimension: 'ROWS', values: [rowValues] } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
        unknownWriteResult = true;
      }
      let after;
      try {
        after = await readSheet('ImportDuplicates');
      } catch {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Не удалось проверить запись решения. Обновите список перед повтором.');
      }
      const verified = find(after);
      if (verified.length !== 1 || !rowsEqual('ImportDuplicates', verified[0]?.rawValues ?? {}, rowValues)) {
        throw new SheetsApiError('POST_WRITE_CONFLICT', 'Контрольное чтение ImportDuplicates выявило расхождение. Автоматический повтор запрещён.');
      }
      return { ok: true, updated: { ...verified[0].values }, alreadyDecided: false, recoveredAfterUnknownResult: unknownWriteResult };
    };
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async function spreadsheetMetadata() {
    return request(`${root}?fields=spreadsheetId,properties.title,sheets.properties(sheetId,title,index)`, { method: 'GET', readOnly: true });
  }
  async function inspectSpreadsheet() {
    const metadata = await spreadsheetMetadata();
    const sheets = (metadata.sheets ?? []).map((sheet) => ({ sheetId: sheet.properties?.sheetId, title: sheet.properties?.title, index: sheet.properties?.index }));
    const names = sheets.map((sheet) => sheet.title);
    const extraSheets = names.filter((name) => !SHEET_ORDER.includes(name) && !DEFAULT_SHEET_NAMES.has(name));
    const headers = {}; const populated = {};
    const valueRanges = names.length
      ? (await readValuesBatch(names.map((name) => `'${name}'!A:Z`))).valueRanges ?? []
      : [];
    names.forEach((name, index) => {
      const grid = valueRanges[index]?.values ?? [];
      headers[name] = grid[0] ?? [];
      populated[name] = !isBlankGrid(grid);
    });
    const defaultNames = names.filter((name) => DEFAULT_SHEET_NAMES.has(name));
    const defaultIsSoleEmpty = names.length === 1 && defaultNames.length === 1 && !populated[defaultNames[0]];
    const headerIssues = {};
    for (const name of names.filter((n) => SHEET_SCHEMAS[n])) {
      if (!validateSheetHeaders(name, headers[name]).ok && populated[name]) headerIssues[name] = 'SCHEMA_MISMATCH';
    }
    const unknownDefaults = defaultNames.filter((name) => !(defaultIsSoleEmpty) && populated[name]);
    const missingSheets = SHEET_ORDER.filter((name) => !names.includes(name));
    const orderedNames = [...sheets].sort((a,b) => a.index - b.index).map((item) => item.title);
    const orderMismatch = SHEET_ORDER.some((name, index) => orderedNames[index] !== name) && SHEET_ORDER.every((name) => names.includes(name));
    const ready = SHEET_ORDER.every((name) => names.includes(name) && validateSheetHeaders(name, headers[name]).ok) && extraSheets.length === 0 && defaultNames.length === 0 && !orderMismatch;
    let status = ready ? 'READY' : defaultIsSoleEmpty ? 'EMPTY' : (extraSheets.length || unknownDefaults.length || Object.keys(headerIssues).length || orderMismatch) ? 'SCHEMA_MISMATCH' : 'PARTIAL';
    return { spreadsheetId: metadata.spreadsheetId ?? spreadsheetId, title: metadata.properties?.title ?? null, sheets, status, missingSheets, extraSheets, headerIssues, schemaVersion: SCHEMA_VERSION, defaultSheet: defaultIsSoleEmpty ? defaultNames[0] : null, populated, orderMismatch };
  }

  async function initializeSheets({ confirmed = false, applicationVersion = '' } = {}) {
    sheetIdCache = null;
    if (confirmed !== true) return { status: 'CONFIRMATION_REQUIRED', changed: false, plan: SHEET_ORDER.map((title, index) => ({ title, index, headers: [...SHEET_SCHEMAS[title]] })) };
    let metadata = await spreadsheetMetadata();
    let sheetMeta = metadata.sheets ?? [];
    let names = sheetMeta.map((item) => item.properties?.title);
    const extras = names.filter((name) => !SHEET_ORDER.includes(name) && !DEFAULT_SHEET_NAMES.has(name));
    if (extras.length) throw new SheetsApiError('SCHEMA_MISMATCH', 'Обнаружены неизвестные листы. Инициализация остановлена без изменения данных.', { details: { extraSheets: extras } });

    const defaultNames = names.filter((name) => DEFAULT_SHEET_NAMES.has(name));
    if (defaultNames.length) {
      if (names.length !== 1) throw new SheetsApiError('SCHEMA_MISMATCH', 'Стандартный лист Sheet1/Лист1 допустим только как единственный лист новой таблицы.');
      const defaultName = defaultNames[0];
      const grid = (await readValues(`'${defaultName}'!A:Z`)).values ?? [];
      if (!isBlankGrid(grid)) throw new SheetsApiError('SCHEMA_MISMATCH', 'Sheet1/Лист1 содержит заголовки или пользовательские данные. Данные сохранены; автоматическое переименование запрещено.');
      const sheetId = sheetMeta[0].properties?.sheetId;
      await request(`${root}:batchUpdate`, { method: 'POST', readOnly: false, body: { requests: [{ updateSheetProperties: { properties: { sheetId, title: 'Transactions', index: 0 }, fields: 'title,index' } }] } });
      names = ['Transactions'];
    }

    // Resume partially completed initializations: add only missing contract sheets.
    metadata = await spreadsheetMetadata(); sheetMeta = metadata.sheets ?? []; names = sheetMeta.map((item) => item.properties?.title);
    const missing = SHEET_ORDER.filter((name) => !names.includes(name));
    if (missing.length) {
      await request(`${root}:batchUpdate`, { method: 'POST', readOnly: false, body: { requests: missing.map((title) => ({ addSheet: { properties: { title, index: SHEET_ORDER.indexOf(title) } } })) } });
    }

    // Write headers only to genuinely empty sheets; never overwrite populated or incompatible data.
    const headerWrites = [];
    for (const name of SHEET_ORDER) {
      const grid = (await readValues(`'${name}'!A:Z`)).values ?? [];
      if (validateSheetHeaders(name, grid[0] ?? []).ok) continue;
      if (!isBlankGrid(grid)) throw new SheetsApiError('SCHEMA_MISMATCH', `Лист ${name} содержит данные с несовместимыми заголовками. Данные сохранены.`, { details: { sheetName: name } });
      headerWrites.push({ range: `'${name}'!A1:${columnName(SHEET_SCHEMAS[name].length - 1)}1`, majorDimension: 'ROWS', values: [[...SHEET_SCHEMAS[name]]] });
    }
    if (headerWrites.length) await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data: headerWrites } });

    // Apply explicit storage formats to every contract column. Text preserves IDs and ISO
    // date/time strings; integer numeric fields stay numeric and display without decimals.
    metadata = await spreadsheetMetadata(); sheetMeta = metadata.sheets ?? [];
    const sheetIds = new Map(sheetMeta.map((item) => [item.properties?.title, item.properties?.sheetId]));
    const formatRequests = [];
    for (const sheetName of SHEET_ORDER) {
      const sheetId = sheetIds.get(sheetName);
      if (!Number.isInteger(sheetId)) continue;
      SHEET_SCHEMAS[sheetName].forEach((column, columnIndex) => {
        if (BOOLEAN_COLUMNS.has(column)) return; // native boolean, General format
        const integer = INTEGER_COLUMNS.has(column);
        const decimal = DECIMAL_COLUMNS.has(column);
        const numberFormat = integer
          ? { type: 'NUMBER', pattern: '0' }
          : decimal
            ? { type: 'NUMBER', pattern: '0.00' }
            : { type: 'TEXT' };
        formatRequests.push({
          repeatCell: {
            range: { sheetId, startColumnIndex: columnIndex, endColumnIndex: columnIndex + 1 },
            cell: { userEnteredFormat: { numberFormat } },
            fields: 'userEnteredFormat.numberFormat',
          },
        });
      });
    }
    if (formatRequests.length) {
      await request(`${root}:batchUpdate`, { method: 'POST', readOnly: false, body: { requests: formatRequests } });
    }

    const verified = await inspectSpreadsheet();
    if (verified.status !== 'READY') throw new SheetsApiError('SCHEMA_VERIFICATION_FAILED', 'После инициализации не подтверждены все 10 листов и заголовков. SchemaVersion не записан.', { details: { status: verified.status, missingSheets: verified.missingSheets, headerIssues: verified.headerIssues } });

    const settings = await readSheet('Settings');
    if (!settings.rows.some(({ values }) => values.SchemaVersion === SCHEMA_VERSION)) {
      await appendRowsBatch('Settings', [{ SchemaVersion: SCHEMA_VERSION, ApplicationVersion: applicationVersion }]);
    }
    return { status: 'READY', changed: true, inspection: verified };
  }

  // QUEUE-13 (W28): cancel of an import. Its operations with Status Confirmed become Archived in one
  // values.batchUpdate (RAW) of two cells per row: Status and UpdatedAt. Rows are found by ImportID, checked
  // again right before the write (same row number, same TransactionID, still Confirmed) and verified after.
  // Only Confirmed rows of this ImportID change, so a retry after a failure re-reads and finishes the rest.
  // Known window (as W16): rows inserted or deleted by hand between the check and the write.
  async function archiveImportTransactions(importId, { changedAt } = {}) {
    if (typeof importId !== 'string' || !importId.trim()) throw new SheetsApiError('INVALID_KEY', 'Требуется ImportID.');
    if (typeof changedAt !== 'string' || !changedAt) throw new SheetsApiError('INVALID_CHANGES', 'Требуется время изменения.');
    const headers = SHEET_SCHEMAS.Transactions;
    const statusColumn = columnName(headers.indexOf('Status'));
    const updatedColumn = columnName(headers.indexOf('UpdatedAt'));
    const idOf = (row) => String(row.values.TransactionID ?? '');
    const targetsOf = (sheet) => sheet.rows.filter(({ values }) => String(values.ImportID ?? '') === importId && values.Status === 'Confirmed');
    const execute = async () => {
      const before = await readSheet('Transactions');
      const targets = targetsOf(before);
      if (targets.length === 0) return { ok: true, archivedCount: 0, recoveredAfterUnknownResult: false };
      if (targets.some(({ values }) => String(values.TransferID ?? '').trim())) {
        throw new SheetsApiError('TRANSFER_LINKED', 'Операция импорта связана с переводом. Отмена остановлена.');
      }
      const ids = targets.map(idOf);
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length || before.rows.filter((row) => ids.includes(idOf(row))).length !== ids.length) {
        throw new SheetsApiError('DUPLICATE_KEY', 'TransactionID операций импорта пуст или не уникален. Отмена остановлена.');
      }
      const preflight = await readSheet('Transactions');
      const byRow = new Map(preflight.rows.map((row) => [row.rowNumber, row]));
      for (const target of targets) {
        const now = byRow.get(target.rowNumber);
        if (!now || idOf(now) !== idOf(target) || now.values.Status !== 'Confirmed') {
          throw new SheetsApiError('ROW_MOVED_CONFLICT', 'Строки Transactions изменились во время отмены. Обновите список и повторите.');
        }
      }
      const data = targets.flatMap(({ rowNumber }) => [
        { range: `'Transactions'!${statusColumn}${rowNumber}`, majorDimension: 'ROWS', values: [['Archived']] },
        { range: `'Transactions'!${updatedColumn}${rowNumber}`, majorDimension: 'ROWS', values: [[changedAt]] },
      ]);
      let unknownWriteResult = false;
      try {
        await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
        unknownWriteResult = true;
      }
      let after;
      try {
        after = await readSheet('Transactions');
      } catch {
        throw new SheetsApiError('ARCHIVE_VERIFICATION_UNKNOWN', 'Не удалось проверить пометку операций. Обновите список и повторите отмену.');
      }
      const afterByRow = new Map(after.rows.map((row) => [row.rowNumber, row]));
      const verified = targets.every((target) => {
        const row = afterByRow.get(target.rowNumber);
        return row && idOf(row) === idOf(target) && row.values.Status === 'Archived';
      });
      if (!verified) {
        throw new SheetsApiError('ARCHIVE_POST_WRITE_CONFLICT', 'Контрольное чтение после пометки операций выявило расхождение. Проверьте лист Transactions.');
      }
      return { ok: true, archivedCount: targets.length, recoveredAfterUnknownResult: unknownWriteResult };
    };
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  // QUEUE-16 (W46): manual edit of several operations in one values.batchUpdate (RAW): only the changed cells
  // and UpdatedAt. Versions are checked on a read right before the write and the cells are verified after it.
  // A row that already carries this changedAt and these values is a finished part of a retry and is skipped.
  // Known window (as W16, W28): rows inserted or deleted by hand between the check and the write.
  // QUEUE-17: transfers — строки Transfers, чей статус меняется тем же запросом, что и обе операции:
  // связь либо записана целиком, либо не записана совсем.
  async function updateTransactionsBatch(items, { changedAt, transfers = [] } = {}) {
    if (!Array.isArray(items) || !items.length) throw new SheetsApiError('EMPTY_BATCH', 'Пакет изменений пуст.');
    if (typeof changedAt !== 'string' || !changedAt) throw new SheetsApiError('INVALID_CHANGES', 'Требуется время изменения.');
    const headers = SHEET_SCHEMAS.Transactions;
    // QUEUE-18: сумма, дата и описание — только у строк «Наличных», внесённых вручную.
    const manual = new Set(['Amount', 'Date', 'Description', 'NormalizedDescription']);
    const allowed = new Set(['CategoryID', 'Comment', 'Status', 'Type', 'TransferID', 'RelatedTransactionID', 'RelationshipStatus', ...manual]);
    for (const { transactionId, expectedUpdatedAt, changes } of items) {
      if (typeof transactionId !== 'string' || !transactionId) throw new SheetsApiError('INVALID_KEY', 'Требуется TransactionID.');
      if (typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt) throw new SheetsApiError('EXPECTED_VERSION_REQUIRED', 'Требуется expectedUpdatedAt из открытой записи.');
      const fields = Object.entries(changes ?? {});
      if (!fields.length || fields.some(([field, value]) => !allowed.has(field) || typeof value !== 'string')) throw new SheetsApiError('INVALID_CHANGES', 'Это поле операции менять нельзя.');
    }
    if (new Set(items.map((item) => item.transactionId)).size !== items.length) throw new SheetsApiError('DUPLICATE_KEY', 'Операция указана в пакете дважды.');
    const isDone = (values, changes) => values.UpdatedAt === changedAt && Object.entries(changes).every(([field, value]) => String(values[field] ?? '') === value);
    const locate = (sheet, id) => {
      const found = sheet.rows.filter(({ values }) => String(values.TransactionID ?? '') === id);
      if (found.length !== 1) throw new SheetsApiError(found.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', 'TransactionID должен встречаться ровно один раз.');
      return found[0];
    };
    const execute = async () => {
      const before = await readSheet('Transactions');
      const data = [];
      const transferFields = ({ status }) => ({ Status: status, ...(status === 'Confirmed' ? { ConfirmedAt: changedAt, ConfirmedBy: 'User' } : {}), UpdatedAt: changedAt });
      const transferDone = (values, entry) => Object.entries(transferFields(entry)).every(([field, value]) => String(values[field] ?? '') === value);
      const locateTransfer = (sheet, id) => {
        const found = sheet.rows.filter(({ values }) => String(values.TransferID ?? '') === id);
        if (found.length !== 1) throw new SheetsApiError(found.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', 'TransferID должен встречаться в Transfers ровно один раз.');
        return found[0];
      };
      if (transfers.length) {
        const sheet = await readSheet('Transfers');
        for (const entry of transfers) {
          const row = locateTransfer(sheet, entry.transferId);
          if (transferDone(row.values, entry)) continue;
          for (const [field, value] of Object.entries(transferFields(entry))) {
            data.push({ range: `'Transfers'!${columnName(SHEET_SCHEMAS.Transfers.indexOf(field))}${row.rowNumber}`, majorDimension: 'ROWS', values: [[value]] });
          }
        }
      }
      for (const { transactionId, expectedUpdatedAt, changes } of items) {
        const row = locate(before, transactionId);
        if (isDone(row.values, changes)) continue;
        if (row.values.UpdatedAt !== expectedUpdatedAt) throw new SheetsApiError('VERSION_CONFLICT', 'Запись изменилась после открытия. Сохранение остановлено.');
        if (Object.keys(changes).some((field) => manual.has(field)) && !isManualRow(row.values)) throw new SheetsApiError('INVALID_CHANGES', 'Это поле операции менять нельзя.');
        for (const [field, value] of Object.entries({ ...changes, ...(changes.Amount ? { Amount: coerceSheetValue('Amount', changes.Amount) } : {}), UpdatedAt: changedAt })) {
          data.push({ range: `'Transactions'!${columnName(headers.indexOf(field))}${row.rowNumber}`, majorDimension: 'ROWS', values: [[value]] });
        }
      }
      if (!data.length) return { ok: true, rows: before.rows, recoveredAfterUnknownResult: false };
      let unknownWriteResult = false;
      try {
        await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
        unknownWriteResult = true;
      }
      let after;
      let transfersAfter = null;
      try {
        after = await readSheet('Transactions');
        if (transfers.length) transfersAfter = await readSheet('Transfers');
      } catch {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменения отправлены, но проверить их не удалось. Повторите действие.', { details: { writeOutcome: 'UNKNOWN' } });
      }
      if (!items.every(({ transactionId, changes }) => isDone(locate(after, transactionId).values, changes))
        || !transfers.every((entry) => transferDone(locateTransfer(transfersAfter, entry.transferId).values, entry))) {
        throw new SheetsApiError('POST_WRITE_CONFLICT', 'Контрольное чтение после записи выявило расхождение. Проверьте лист Transactions.');
      }
      return { ok: true, rows: after.rows, recoveredAfterUnknownResult: unknownWriteResult };
    };
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Выполнить запись в общей очереди. */
  function enqueue(execute) {
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  // QUEUE-20 (W64): дописать заголовок AccountID в лист Budgets прежней таблицы. Пишется одна ячейка, и только
  // когда столбец под ней пуст: чужие данные под этим заголовком стали бы счетами.
  // Так же дописывается заголовок CreditLimit в лист Accounts (16.12.2026).
  async function ensureOptionalColumn(sheetName, header) {
    const headers = SHEET_SCHEMAS[sheetName];
    const place = headers.indexOf(header);
    return enqueue(async () => {
      const before = await readSheet(sheetName);
      if (before.headers[place] === header) return { ok: true, added: false };
      if (before.values.some((row) => row?.[place] != null && row[place] !== '')) throw new SheetsApiError('SCHEMA_MISMATCH', `В листе ${sheetName} столбец ${columnName(place)} занят. Освободите его: там должен быть ${header}.`);
      try {
        await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data: [{ range: `'${sheetName}'!${columnName(place)}1`, majorDimension: 'ROWS', values: [[header]] }] } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
      }
      let after;
      try { after = await readSheet(sheetName); } catch {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменения отправлены, но проверить их не удалось. Повторите действие.', { details: { writeOutcome: 'UNKNOWN' } });
      }
      if (after.headers[place] !== header) throw new SheetsApiError('POST_WRITE_CONFLICT', `Столбец ${header} в листе ${sheetName} не появился.`);
      return { ok: true, added: true };
    });
  }
  const ensureBudgetAccountColumn = () => ensureOptionalColumn('Budgets', 'AccountID');
  const ensureAccountLimitColumn = () => ensureOptionalColumn('Accounts', 'CreditLimit');
  // InTotal стоит после CreditLimit: сначала нужен заголовок CreditLimit.
  const ensureAccountTotalColumn = async () => { await ensureAccountLimitColumn(); return ensureOptionalColumn('Accounts', 'InTotal'); };

  /**
   * QUEUE-20 (W65, W69): изменить или удалить строки Budgets или Rules. Чужую правку ловит сравнение прежних значений.
   * items: [{ key, expected, next }] — значения всех столбцов; next: null очищает строку (пустые строки не читаются).
   * Строка, где уже next, не переписывается: повтор после сбоя продолжает с того же места.
   */
  async function updateKeyedRows(sheetName, items) {
    const headers = SHEET_SCHEMAS[sheetName];
    const [keyColumn] = headers;
    if (!Array.isArray(items) || !items.length) throw new SheetsApiError('EMPTY_BATCH', 'Пакет изменений пуст.');
    const prepared = items.map(({ key, expected, next }) => {
      if (typeof key !== 'string' || !key || !expected) throw new SheetsApiError('INVALID_KEY', `Требуются ${keyColumn} и прежние значения.`);
      const full = (values) => toRowValues(sheetName, { ...values, [keyColumn]: key });
      return { key, expected: full(expected), next: next ? full(next) : null };
    });
    if (new Set(prepared.map((item) => item.key)).size !== prepared.length) throw new SheetsApiError('DUPLICATE_KEY', 'Строка выбрана дважды.');
    const find = (sheet, key) => {
      const found = sheet.rows.filter(({ values }) => String(values[keyColumn] ?? '').trim() === key);
      if (found.length > 1) throw new SheetsApiError('DUPLICATE_KEY', `${keyColumn} встречается в листе ${sheetName} несколько раз.`);
      return found[0] ?? null;
    };
    const isDone = (row, next) => (next ? Boolean(row) && rowsEqual(sheetName, row.rawValues, next) : !row);
    return enqueue(async () => {
      const before = await readSheet(sheetName);
      const data = [];
      for (const { key, expected, next } of prepared) {
        const row = find(before, key);
        if (isDone(row, next)) continue;
        if (!row || !rowsEqual(sheetName, row.rawValues, expected)) throw new SheetsApiError('VERSION_CONFLICT', 'Строка изменилась после открытия. Сохранение остановлено.');
        // В Budgets столбца AccountID может ещё не быть: пустое значение в него не пишется.
        const values = next ?? headers.map(() => '');
        const width = before.headers.length < headers.length && values.at(-1) === '' ? headers.length - 1 : headers.length;
        data.push({ range: `'${sheetName}'!A${row.rowNumber}:${columnName(width - 1)}${row.rowNumber}`, majorDimension: 'ROWS', values: [values.slice(0, width)] });
      }
      if (!data.length) return { ok: true, updatedRows: 0 };
      try {
        await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
      }
      let after;
      try { after = await readSheet(sheetName); } catch {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменения отправлены, но проверить их не удалось. Повторите действие.', { details: { writeOutcome: 'UNKNOWN' } });
      }
      if (!prepared.every(({ key, next }) => isDone(find(after, key), next))) throw new SheetsApiError('POST_WRITE_CONFLICT', `Контрольное чтение после записи выявило расхождение. Проверьте лист ${sheetName}.`);
      return { ok: true, updatedRows: data.length };
    });
  }
  const updateBudgetRows = (items) => updateKeyedRows('Budgets', items);
  const updateRuleRows = (items) => updateKeyedRows('Rules', items);

  // QUEUE-18 (W55): название и видимость счёта. В Accounts нет UpdatedAt, поэтому чужая правка видна по прежним
  // значениям: запись идёт, только если обе ячейки те же, что видел пользователь. Уже записанное — готово.
  async function updateAccountRow(accountId, { bank, expected, changes } = {}) {
    if (typeof accountId !== 'string' || !accountId) throw new SheetsApiError('INVALID_KEY', 'Требуется AccountID.');
    if (typeof changes?.AccountName !== 'string' || typeof changes?.IsActive !== 'boolean' || !expected) throw new SheetsApiError('INVALID_CHANGES', 'Неверные изменения счёта.');
    // CreditLimit — только если его меняют: целое число тиынов или null (пусто).
    const withLimit = 'CreditLimit' in changes;
    if (withLimit && changes.CreditLimit !== null && !Number.isSafeInteger(changes.CreditLimit)) throw new SheetsApiError('INVALID_CHANGES', 'Неверный кредитный лимит.');
    // InTotal — только если его меняют: true, false или null (по умолчанию).
    const withTotal = 'InTotal' in changes;
    if (withTotal && changes.InTotal !== null && typeof changes.InTotal !== 'boolean') throw new SheetsApiError('INVALID_CHANGES', 'Неверный признак общего остатка.');
    const limitOf = (value) => (value === '' || value == null ? null : Number(value));
    const totalOf = (value) => (value === true || value === 'TRUE' || value === 'true' ? true : value === false || value === 'FALSE' || value === 'false' ? false : null);
    const same = (values, wanted) => String(values.AccountName ?? '') === wanted.AccountName && (values.IsActive !== false) === wanted.IsActive
      && (!withLimit || !('CreditLimit' in wanted) || limitOf(values.CreditLimit) === wanted.CreditLimit)
      && (!withTotal || !('InTotal' in wanted) || totalOf(values.InTotal) === wanted.InTotal);
    const locate = (sheet) => {
      const found = sheet.rows.filter(({ values }) => String(values.AccountID ?? '').trim() === accountId && String(values.Bank ?? '').trim() === bank);
      if (found.length !== 1) throw new SheetsApiError(found.length ? 'DUPLICATE_KEY' : 'ROW_NOT_FOUND', 'Счёт должен встречаться в Accounts ровно один раз.');
      return found[0];
    };
    const execute = async () => {
      const row = locate(await readSheet('Accounts'));
      if (same(row.values, changes)) return { ok: true, updated: { ...row.values } };
      if (!same(row.values, expected)) throw new SheetsApiError('VERSION_CONFLICT', 'Счёт изменился после открытия. Сохранение остановлено.');
      const headers = SHEET_SCHEMAS.Accounts;
      const data = ['AccountName', 'IsActive', ...(withLimit ? ['CreditLimit'] : []), ...(withTotal ? ['InTotal'] : [])].map((field) => ({
        range: `'Accounts'!${columnName(headers.indexOf(field))}${row.rowNumber}`, majorDimension: 'ROWS', values: [[changes[field] ?? '']],
      }));
      try {
        await request(`${root}/values:batchUpdate`, { method: 'POST', readOnly: false, body: { valueInputOption: 'RAW', data } });
      } catch (error) {
        if (!isUnknownWrite(error)) throw error;
      }
      let after;
      try { after = locate(await readSheet('Accounts')); } catch {
        throw new SheetsApiError('UPDATE_VERIFICATION_UNKNOWN', 'Изменения отправлены, но проверить их не удалось. Повторите действие.', { details: { writeOutcome: 'UNKNOWN' } });
      }
      if (!same(after.values, changes)) throw new SheetsApiError('POST_WRITE_CONFLICT', 'Контрольное чтение после записи выявило расхождение. Проверьте лист Accounts.');
      return { ok: true, updated: { ...after.values } };
    };
    const result = writeQueue.then(execute, execute);
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  return Object.freeze({ readSheet, updateAccountRow, ensureBudgetAccountColumn, ensureAccountLimitColumn, ensureAccountTotalColumn, updateBudgetRows, updateRuleRows, appendRowsBatch, updateRowOptimistic, updateTransactionsBatch, updateImportLogStatus, cancelImportLog, archiveImportTransactions, updateDuplicateDecision, inspectSpreadsheet, initializeSheets, schemas: SHEET_SCHEMAS, sheetOrder: SHEET_ORDER });
}
