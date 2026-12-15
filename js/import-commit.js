/**
 * Idempotent, resumable import writer. No UI or browser dependencies.
 * The preview object keeps a stable commitState for retries in the same page.
 * A caller that persists previews across reloads must persist commitState too.
 */
import { confirmDrafts, ImportBlockedError } from './import-queue.js';
import { fromTransactionRows, toTransactionRows, toImportDuplicateRow, toImportLogRow } from './sheet-records.js';
import { SHEET_SCHEMAS, SCHEMA_VERSION } from './sheets-api.js';
import { parseMinor, NormalizationError } from './normalizer.js';
import { findDuplicates } from './duplicate-check.js';
import { EDIT_REASON, REVIEWED, isUserExcluded } from './change-history.js';
import { applyRules, loadImportRules } from './rule-import.js';

const newId = () => globalThis.crypto.randomUUID();
const blank = (value) => value == null || value === '';

export class ImportCommitError extends Error {
  constructor(code, message, { cause = null, recoveryState = null, recoverable = null, reason = null, rowNumber = null, columns = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImportCommitError';
    this.code = code;
    this.recoveryState = recoveryState;
    this.recoverable = recoverable ?? isRecoverableError(code);
    // Diagnostic reason for the screen: a code name and a row number only, never cell values.
    this.reason = reason;
    this.rowNumber = rowNumber;
    this.columns = columns;
  }
}

function isRecoverableError(code) {
  // Unknown write outcomes and data conflicts require reconciliation, not retry.
  if (['UNKNOWN', 'CONFLICT', 'BLOCKED', 'INVALID_SHEETS_API', 'INVALID_NOW'].includes(code)) return false;
  // Session expiry and ordinary transport/service failures can be retried after
  // restoring access; writes are idempotently reconciled by stable row IDs.
  return true;
}

function mapError(error) {
  if (error instanceof ImportBlockedError) return 'BLOCKED';
  // W11: invalid data does not become valid on retry: amounts of the statement, row shape.
  if (error instanceof NormalizationError) return 'BLOCKED';
  if (['INVALID_ROW', 'UNKNOWN_COLUMNS'].includes(error?.code)) return 'BLOCKED';
  if (['AUTH_REQUIRED', 'ACCESS_DENIED'].includes(error?.code)) return 'SESSION';
  if (['UNKNOWN_WRITE_RESULT', 'APPEND_VERIFICATION_UNKNOWN', 'UPDATE_VERIFICATION_UNKNOWN', 'IMPORT_LOG_VERIFICATION_UNKNOWN'].includes(error?.code)) return 'UNKNOWN';
  // WRITE_RESULT_CONFLICT means the write outcome could not be reconciled to the
  // requested payload. It is a hard conflict: never retry it automatically.
  // Exception: IMPORT_LOG_ROW_MOVED_CONFLICT is CONFLICT but recoverable (see RECOVERABLE_CONFLICTS).
  if (['WRITE_RESULT_CONFLICT', 'DUPLICATE_KEY', 'APPEND_POST_WRITE_CONFLICT', 'POST_WRITE_CONFLICT', 'IMPORT_STATUS_CONFLICT', 'IMPORT_LOG_POST_WRITE_CONFLICT', 'IMPORT_LOG_ROW_IDENTITY_CONFLICT', 'IMPORT_LOG_ROW_MOVED_CONFLICT', 'ROW_NOT_FOUND'].includes(error?.code)) return 'CONFLICT';
  if (['SCHEMA_MISMATCH', 'INVALID_SHEET_VALUE', 'SCHEMA_VERIFICATION_FAILED', 'INVALID_KEY', 'INVALID_CHANGES', 'INVALID_IMPORT_STATUS', 'INVALID_IMPORT_LOG_FIELDS', 'INVALID_IMPORT_LOG_VALUE', 'UNKNOWN_SHEET', 'EMPTY_BATCH'].includes(error?.code)) return 'BLOCKED';
  return 'FAILED';
}

// The ImportLog row moved before the status update, so updateImportLogStatus wrote
// nothing. Reloading and uploading the same file resumes the Processing import.
const RECOVERABLE_CONFLICTS = new Set(['IMPORT_LOG_ROW_MOVED_CONFLICT']);

// W12: a Sheets cell holds at most 50 000 characters. A longer Warnings value would make the final
// status write fail on every attempt and leave the import in Processing for good.
export const WARNINGS_LIMIT = 45000;
export function formatWarnings(messages) {
  const counts = new Map();
  for (const message of messages) counts.set(message, (counts.get(message) ?? 0) + 1);
  const lines = [...counts].map(([message, count]) => (count > 1 ? `${message} ×${count}` : message));
  let text = '';
  let shown = 0;
  for (const line of lines) {
    const next = text ? `${text}\n${line}` : line;
    if (next.length > WARNINGS_LIMIT) break;
    text = next; shown += 1;
  }
  if (shown === 0 && lines.length) { text = lines[0].slice(0, WARNINGS_LIMIT); shown = 1; }
  if (shown < lines.length) text += `\n… и ещё ${lines.length - shown} сообщений не показано`;
  return text;
}

// W11: fields without which an existing Transactions row cannot be matched for duplicates.
const REQUIRED_TRANSACTION_FIELDS = ['TransactionID', 'Bank', 'AccountID', 'Date', 'Amount', 'Currency', 'Direction'];

// W5: a Processing row of another ImportID (another tab or attempt) is resumed only once it is
// older than this. A younger row may still be written by its owner right now.
export const RESUME_GRACE_MS = 3 * 60 * 1000;

/**
 * W21: after the W4 winner of a file is complete, its empty loser rows (same Bank, AccountID and
 * FileHash, a larger row number, still Processing, not a single Transactions row under their ImportID)
 * are marked Superseded so that they no longer look like an unfinished import. Best effort: a failure
 * here never changes the result of the import; the row stays Processing and W4 still treats it as a loser.
 */
async function supersedeLosers(sheetsApi, { winnerImportId, isSameFile, txImportIds }) {
  try {
    const { rows } = await sheetsApi.readSheet('ImportLog');
    const winner = rows.find(({ values }) => values.ImportID === winnerImportId);
    if (!winner || !['Completed', 'CompletedWithWarnings'].includes(winner.values.ImportStatus)) return 0;
    const losers = rows.filter((row) => isSameFile(row) && row.rowNumber > winner.rowNumber &&
      !blank(row.values.ImportID) && row.values.ImportID !== winnerImportId &&
      row.values.ImportStatus === 'Processing' && !txImportIds.has(row.values.ImportID));
    let marked = 0;
    for (const loser of losers) {
      try {
        await sheetsApi.updateImportLogStatus(loser.values.ImportID, { ImportStatus: 'Superseded', Warnings: `Заменён импортом ${winnerImportId}` });
        marked += 1;
      } catch { /* left Processing; W4 still treats it as an empty loser */ }
    }
    return marked;
  } catch {
    return 0;
  }
}

function rowEqual(headers, left, right) {
  return headers.every((header) => {
    const a = left?.[header]; const b = right?.[header];
    if (blank(a) && blank(b)) return true;
    if (typeof a === 'number' && typeof b === 'string' && b.trim() !== '') return a === Number(b);
    if (typeof b === 'number' && typeof a === 'string' && a.trim() !== '') return b === Number(a);
    return a === b;
  });
}

async function ensureRows(sheetsApi, sheetName, rows) {
  if (!rows.length) return { appended: 0, present: 0 };
  const headers = SHEET_SCHEMAS[sheetName];
  const key = headers[0];
  const current = await sheetsApi.readSheet(sheetName);
  const append = [];
  let present = 0;
  for (const row of rows) {
    const matches = current.rows.filter(({ values }) => String(values[key] ?? '') === String(row[key] ?? ''));
    if (matches.length > 1) throw new ImportCommitError('CONFLICT', `${sheetName}: ключ ${key} встречается более одного раза.`);
    if (matches.length === 1) {
      if (!rowEqual(headers, matches[0].values, row)) {
        throw new ImportCommitError('CONFLICT', `${sheetName}: существующая строка ${key} имеет другие значения.`);
      }
      present += 1;
    } else append.push(row);
  }
  if (append.length) await sheetsApi.appendRowsBatch(sheetName, append);
  return { appended: append.length, present };
}

function flattenPreview(preview) {
  if (!preview || !Array.isArray(preview.drafts)) throw new TypeError('preview.drafts must be an array');
  const drafts = preview.drafts.map((draft) => {
    if (draft.tx) return {
      draftId: draft.draftId, ...draft.tx, importId: preview.importId, fingerprint: draft.fingerprint,
      status: draft.check?.status ?? 'Pending',
      validationErrors: draft.check?.errors ?? [],
      validationWarnings: draft.check?.warnings ?? [],
      userComment: draft.userComment ?? '',
      createdAt: draft.createdAt ?? null,
      updatedAt: draft.updatedAt ?? null,
    };
    return draft;
  });
  return { ...preview, drafts };
}

// W8: only an exact match (Fingerprint, or the bank's own SourceID) excludes a draft from writing.
// A Composite match (same bank, account, date, amount, currency, direction, other description) is
// only a possible duplicate: the draft is written and the pair is logged in ImportDuplicates as Pending.
const EXCLUDING_TIERS = ['Fingerprint', 'SourceID'];
const POSSIBLE_TIER = 'Composite';

/**
 * Pairs drafts with existing rows one to one, tier by tier: Fingerprint, then SourceID among the
 * rest, then Composite among the rest. Within a tier a maximum bipartite matching is used, so a
 * flexible draft does not take the only candidate of a later constrained draft. A lower tier never
 * takes an existing row or a draft already paired by a higher tier.
 * Returns { excluded, possible }: excluded drafts are not written, possible ones are written.
 */
function chooseExternalDuplicates(prepared, existing) {
  const existingById = new Map(existing.map((tx) => [tx.transactionId, tx]));
  const userDecisions = new Map((prepared.userDuplicateDecisions ?? []).map((record) => [`${record.draftId}|${record.existingTransactionId}`, record.decision]));
  // A draft with validation errors is never written (confirmDrafts skips it), so it must not take
  // an existing row away from a writable draft in any tier.
  const unwritable = new Set(prepared.drafts.filter((draft) => (draft.validationErrors ?? []).length > 0).map((draft) => draft.draftId));
  const candidates = [];
  for (const record of prepared.duplicates ?? []) {
    if (record.matchDetails?.withinImport || !record.existingTransactionId) continue;
    if (unwritable.has(record.draftId)) continue;
    if (userDecisions.get(`${record.draftId}|${record.existingTransactionId}`) === 'NotDuplicate') continue;
    // A row already written by this same ImportID is a retry, not an external duplicate.
    const found = existingById.get(record.existingTransactionId);
    if (!found || found.importId === prepared.importId) continue;
    candidates.push(record);
  }
  const usedDrafts = new Set();
  const usedExisting = new Set();
  const matchTier = (method) => {
    const byDraft = new Map();
    for (const record of candidates) {
      if (record.matchMethod !== method || usedDrafts.has(record.draftId) || usedExisting.has(record.existingTransactionId)) continue;
      const list = byDraft.get(record.draftId) ?? [];
      list.push(record); byDraft.set(record.draftId, list);
    }
    const ownerByExisting = new Map();
    const recordByDraft = new Map();
    const visit = (draftId, seen) => {
      for (const candidate of byDraft.get(draftId) ?? []) {
        const existingId = candidate.existingTransactionId;
        if (seen.has(existingId)) continue;
        seen.add(existingId);
        const previousOwner = ownerByExisting.get(existingId);
        if (!previousOwner || visit(previousOwner, seen)) {
          ownerByExisting.set(existingId, draftId);
          recordByDraft.set(draftId, candidate);
          return true;
        }
      }
      return false;
    };
    for (const draft of prepared.drafts) if (byDraft.has(draft.draftId)) visit(draft.draftId, new Set());
    const chosen = [...recordByDraft.values()];
    for (const record of chosen) { usedDrafts.add(record.draftId); usedExisting.add(record.existingTransactionId); }
    return chosen;
  };
  const excluded = EXCLUDING_TIERS.flatMap(matchTier);
  const possible = matchTier(POSSIBLE_TIER);
  return { excluded, possible };
}

/** TransactionID операций, исключённых самим пользователем; операции отменённых импортов не в счёт. */
async function loadExcludedByUser(sheetsApi, { transactions, logs, importId }) {
  const cancelled = new Set(logs.filter(({ values }) => values.ImportStatus === 'Cancelled').map(({ values }) => values.ImportID));
  const archived = transactions.filter(({ values }) => values.Status === 'Archived' && values.ImportID !== importId && !cancelled.has(values.ImportID));
  if (!archived.length) return new Set(); // обычный случай: лишнего чтения нет
  const events = (await sheetsApi.readSheet('ChangeLog')).rows.map((row) => row.values);
  return new Set(archived.filter(({ values }) => isUserExcluded(values, events)).map(({ values }) => values.TransactionID));
}

async function makeChangeRows(transactions, importId, state, now, existingRows = []) {
  const byTransaction = new Map();
  for (const row of existingRows) {
    // Only creation events: a later Status change of the same operation (W18) is not a second creation.
    if (row.ChangeType !== 'Created') continue;
    const list = byTransaction.get(row.TransactionID) ?? [];
    list.push(row); byTransaction.set(row.TransactionID, list);
  }
  // W10: the group is taken only from this import's own creation events (Reason `Import <importId>`),
  // never from another import's rows; otherwise a new group.
  if (!state.changeGroupId) {
    const own = existingRows.find((row) => row.ChangeType === 'Created' && row.Reason === `Import ${importId}` && !blank(row.ChangeGroupID));
    // W15: without own rows the group is derived from the ImportID, so two devices resuming the same
    // import build identical creation events and the second finds the first's rows by key.
    state.changeGroupId = own?.ChangeGroupID ?? await stableUuid(`pfa-change-group|${importId}`);
  }
  const ids = new Map((state.changeRows ?? []).map((row) => [row.TransactionID, row.ChangeID]));
  const rows = [];
  for (const tx of transactions) {
    const found = byTransaction.get(tx.transactionId) ?? [];
    if (found.length > 1) throw new ImportCommitError('CONFLICT', `ChangeLog: для операции ${tx.transactionId} найдено несколько событий создания.`);
    if (found.length === 1) { rows.push(found[0]); continue; }
    rows.push({
      ChangeID: ids.get(tx.transactionId) ?? await stableUuid(`pfa-change|${tx.transactionId}|Created`), ChangeGroupID: state.changeGroupId,
      EntityType: 'Transaction', EntityID: tx.transactionId, TransactionID: tx.transactionId,
      Field: '', OldValue: '', NewValue: '', ChangeType: 'Created', ChangedAt: now,
      ChangedBy: 'User', Source: 'Import', RelatedEntityType: '', RelatedEntityID: '',
      Reason: `Import ${importId}`,
    });
  }
  return rows;
}

/**
 * QUEUE-20 (W69): one event per operation whose category was set by a rule, so that the history names the rule and the
 * category does not look like a manual one. Edits are blocked while the import is Processing, so on a resume a category
 * in the sheet can only come from a rule. A row already written is reused by its key.
 */
async function makeRuleRows(transactions, importId, state, now, existingRows = [], draftTypes = new Map()) {
  const known = new Map(existingRows.map((row) => [row.ChangeID, row]));
  const rows = [];
  for (const tx of transactions) {
    const ruleId = state.ruleIds?.get(tx.transactionId) ?? '';
    const event = async (suffix, Field, OldValue, NewValue) => {
      const id = await stableUuid(`pfa-change|${tx.transactionId}|${suffix}`);
      rows.push(known.get(id) ?? {
        ChangeID: id, ChangeGroupID: state.changeGroupId, EntityType: 'Transaction', EntityID: tx.transactionId, TransactionID: tx.transactionId,
        Field, OldValue, NewValue, ChangeType: 'Update', ChangedAt: now,
        ChangedBy: 'Rule', Source: 'Import', RelatedEntityType: ruleId ? 'Rule' : '', RelatedEntityID: ruleId, Reason: EDIT_REASON.RULE,
      });
    };
    // Правило могло сменить вид операции (перевод -> расход) или отметить перевод проверенным: это тоже видно в истории.
    // На повторе с новой страницы прежний вид берётся из черновика выписки.
    const before = state.ruleIds?.retyped?.get(tx.transactionId) ?? draftTypes.get(tx.transactionId);
    if (before && before !== tx.type) await event('RuleType', 'Type', before, tx.type);
    if (!blank(tx.categoryId)) await event('Rule', 'CategoryID', '', tx.categoryId);
    if (state.ruleIds?.has(tx.transactionId) && tx.relationshipStatus === REVIEWED) await event('RuleRelation', 'RelationshipStatus', '', REVIEWED);
  }
  return rows;
}

async function makeDuplicateRows(sheetsApi, records, importId) {
  if (!records.length) return [];
  const current = await sheetsApi.readSheet('ImportDuplicates');
  const rows = [];
  for (const record of records) {
    // Rows written by code before W15 carry random DraftIDs that change after a page reload.
    // For a resumed Processing import, preserve an already-written duplicate row
    // by its stable pair (ImportID, ExistingTransactionID), even if DraftID changed.
    const matches = current.rows.filter(({ values }) =>
      values.ImportID === importId && values.ExistingTransactionID === record.existingTransactionId);
    if (matches.length > 1) throw new ImportCommitError('CONFLICT', `ImportDuplicates: для ExistingTransactionID ${record.existingTransactionId} найдено несколько результатов в этом импорте.`);
    if (matches.length === 1) { rows.push(matches[0].values); continue; }
    // W15: the key of a new row is derived from the pair, so a second device resuming the same import
    // builds the same row and finds the first one's by key.
    rows.push(toImportDuplicateRow({
      ...record, duplicateCheckId: await stableUuid(`pfa-dup|${importId}|${record.existingTransactionId}`),
      decision: record.decision ?? 'Pending', importId,
    }));
  }
  return rows;
}

/**
 * ParserVersion в ImportLog: версия парсера и последние 4 цифры номера карты из шапки выписки
 * («freedom-supercard/1.1;card=4110»). По окончанию карты счёт подписывается на экранах.
 */
function parserVersionOf(fileInfo, info) {
  const base = fileInfo.parserVersion ?? info?.parserVersion ?? null;
  const card = String(info?.cardMask ?? '').match(/(\d{4})$/)?.[1];
  return card ? `${base ?? 'pdf'};card=${card}` : base;
}

function statementTotalMinor(info) {
  if (info?.statementTotal != null) return typeof info.statementTotal === 'number' ? info.statementTotal : parseMinor(info.statementTotal, { allowZero: true });
  if (info?.totalDebit == null || info?.totalCredit == null) return null;
  return parseMinor(info.totalDebit, { allowZero: true }) + parseMinor(info.totalCredit, { allowZero: true });
}

/**
 * W7: before a final status the rows actually present in Transactions under this ImportID must match
 * what this import was to write. Compared by count (rows written before W15 have IDs that differ after a page reload) and,
 * when this run wrote the rows, by the multiset of Fingerprint. On a resume that skipped writing, the
 * count may equal either ImportedCount of the Processing row (set at registration to the number of
 * operations to write) or the count recomputed from the current preview: the attempt that wrote the
 * rows may have seen another set of duplicates than the one that registered the row.
 * A mismatch leaves ImportLog in Processing for manual reconciliation.
 */
function verifyWrittenTransactions(writtenRows, state, draftIds = new Set()) {
  const logged = state.importLogProcessing?.ImportedCount;
  const candidates = state.skipTransactionWrites
    ? [blank(logged) ? Number.NaN : Number(logged), state.expectedFromPreview]
    : [state.transactions.length];
  const expected = [...new Set(candidates.filter((value) => Number.isSafeInteger(value) && value >= 0))];
  const fail = (detail) => {
    throw new ImportCommitError('UNKNOWN', `Лист Transactions не совпадает с импортом: ${detail}. Итоговый статус не записан, импорт остаётся в Processing.`, { recoveryState: state, recoverable: false });
  };
  if (!expected.length) fail('ожидаемое число операций неизвестно');
  if (!expected.includes(writtenRows.length)) fail(`строк ${writtenRows.length}, ожидалось ${expected.join(' или ')}`);
  if (!state.skipTransactionWrites) {
    const sorted = (list) => list.map((value) => String(value ?? '')).sort();
    const actual = sorted(writtenRows.map(({ values }) => values.Fingerprint));
    const wanted = sorted(state.transactions.map((tx) => tx.fingerprint));
    if (actual.some((value, index) => value !== wanted[index])) fail('отпечатки операций отличаются от записанных');
  }
  // W22: after W15 a TransactionID is derived from the ImportID and the operation. A repeated ID means a
  // row was copied by hand; on a resume every written row must be one of this statement's operations.
  const ids = writtenRows.map(({ values }) => String(values.TransactionID ?? ''));
  if (new Set(ids).size !== ids.length) fail('TransactionID повторяется');
  if (!state.skipTransactionWrites) return null;
  const checkable = writtenRows.filter(({ values }) => !blank(values.Fingerprint)).map(({ values }) => String(values.TransactionID ?? ''));
  const known = checkable.filter((id) => draftIds.has(id)).length;
  if (known === checkable.length) return null;
  // Rows written before W15 carry random IDs: only their count can be checked.
  if (known === 0) return 'Операции этого импорта записаны прежней версией приложения: при продолжении сверено только их количество.';
  fail('часть строк не относится к операциям этой выписки (возможно, импорт начат другой версией приложения)');
}

/** Contract: commitImport({ sheetsApi, preview, fileInfo, now }). */
// W15: deterministic TransactionID = SHA-256("pfa-tx|ImportID|Fingerprint|n"), where n numbers identical
// operations of one statement in statement order (they all are written, rule 3). Formatted as an
// RFC 9562 version 8 UUID. A draft without a Fingerprint keeps its DraftID.
export async function stableTransactionIds(drafts, importId) {
  const seen = new Map();
  const ids = new Map();
  for (const draft of drafts) {
    if (blank(draft.fingerprint) || blank(importId)) continue;
    const ordinal = seen.get(draft.fingerprint) ?? 0;
    seen.set(draft.fingerprint, ordinal + 1);
    ids.set(draft.draftId, await stableUuid(`pfa-tx|${importId}|${draft.fingerprint}|${ordinal}`));
  }
  return ids;
}

/** SHA-256 of the text as an RFC 9562 version 8 UUID. */
export async function stableUuid(text) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const hex = [...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, '0'));
  hex[6] = `8${hex[6][1]}`;
  hex[8] = ((parseInt(hex[8], 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// W13: only one import writes at a time in this browser. Two tabs resuming the same Processing row, or
// writing two overlapping statements, would otherwise both pass W4 and write the same operations.
// The lock is released by the browser when the tab closes or crashes. Without Web Locks (old browsers,
// Node) the import runs unlocked, as before.
export const IMPORT_LOCK_NAME = 'pfa-import-commit';

/**
 * Freedom (multi-currency card): one PDF holds operations of several accounts (KZT, USD).
 * preview.parts has one preview per account; each is written as its own import (own ImportLog row,
 * Bank + AccountID + FileHash), one after another. A retry after a failure finds the parts already
 * written as completed and goes on with the rest.
 */
export async function commitImport(options = {}) {
  const parts = options.preview?.parts;
  if (Array.isArray(parts) && parts.length > 1) {
    const results = [];
    for (const part of parts) {
      results.push(await commitImportPart({ ...options, preview: part, fileInfo: { ...(options.fileInfo ?? {}), accountId: part.info?.accountNumber } }));
    }
    const sum = (key) => results.reduce((total, r) => total + (Number(r[key]) || 0), 0);
    return {
      importId: results[0].importId,
      importIds: results.map((r) => r.importId),
      importStatus: results.every((r) => r.importStatus === 'Completed') ? 'Completed'
        : results.every((r) => ['Completed', 'CompletedWithWarnings'].includes(r.importStatus)) ? 'CompletedWithWarnings' : results.find((r) => !['Completed', 'CompletedWithWarnings'].includes(r.importStatus)).importStatus,
      importedCount: sum('importedCount'), duplicateCount: sum('duplicateCount'),
      possibleDuplicateCount: sum('possibleDuplicateCount'), supersededCount: sum('supersededCount'), categorizedCount: sum('categorizedCount'),
      ruleWarning: results.find((r) => r.ruleWarning)?.ruleWarning ?? null,
      alreadyCompleted: results.every((r) => r.alreadyCompleted === true) || undefined,
      parts: results,
    };
  }
  return commitImportPart(options);
}

async function commitImportPart(options = {}) {
  const locks = 'locks' in options ? options.locks : globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') return commitImportUnlocked(options);
  let entered = false;
  try {
    return await locks.request(IMPORT_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true;
      if (!lock) {
        throw new ImportCommitError('IMPORT_IN_PROGRESS', 'В другой вкладке сейчас идёт запись импорта. Дождитесь её завершения и повторите.', { recoveryState: options.preview?.commitState, recoverable: true });
      }
      return commitImportUnlocked(options);
    });
  } catch (error) {
    // The lock manager itself refused (e.g. SecurityError on an opaque origin) before the import ran:
    // run unlocked, W4/W5 still guard the sheet. Errors from inside the import pass through unchanged.
    if (entered) throw error;
    return commitImportUnlocked(options);
  }
}

async function commitImportUnlocked({ sheetsApi, preview, fileInfo = {}, now = new Date() } = {}) {
  if (!sheetsApi || typeof sheetsApi.readSheet !== 'function' || typeof sheetsApi.appendRowsBatch !== 'function' || typeof sheetsApi.updateImportLogStatus !== 'function') {
    throw new ImportCommitError('INVALID_SHEETS_API', 'sheetsApi должен предоставлять readSheet, appendRowsBatch и updateImportLogStatus.');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new ImportCommitError('INVALID_NOW', 'Параметр now должен быть валидным объектом Date.');
  }
  const prepared = flattenPreview(preview);
  // W6: Bank + AccountID + FileHash identify the file. Without any of them a repeated upload could
  // not be matched to its earlier import, so the import is refused before any call to the API.
  const identity = {
    bank: fileInfo.bank ?? prepared.drafts[0]?.bank ?? null,
    accountId: fileInfo.accountId ?? preview.info?.accountNumber ?? prepared.drafts[0]?.accountId ?? null,
    fileHash: fileInfo.hash ?? fileInfo.fileHash ?? null,
  };
  const missingIdentity = Object.entries(identity).filter(([, value]) => value == null || String(value).trim() === '').map(([key]) => key);
  if (missingIdentity.length) {
    throw new ImportCommitError('BLOCKED', `Не удалось определить файл выписки (${missingIdentity.join(', ')}). Импорт остановлен.`, { recoverable: false, reason: 'FILE_IDENTITY_MISSING' });
  }
  const ownImportId = prepared.importId;
  const stamp = now.toISOString();
  // W5: until this attempt has registered its ImportLog row nothing is written under it, so the cache
  // is dropped. Otherwise CreatedAt of a later registration would carry the time of a failed first try
  // and look older than it is to other tabs.
  if (preview.commitState && !preview.commitState.registered) preview.commitState = undefined;
  const state = preview.commitState ?? { createdAt: stamp };
  preview.commitState = state;
  state.createdAt ??= stamp;

  try {
    // A read is the session/access preflight. No write happens before it succeeds.
    const txRead = await sheetsApi.readSheet('Transactions');
    // W11: a partly filled row (edited by hand) cannot be compared for duplicates. Retrying does not
    // help, so the import is blocked with the row number until the row is fixed or deleted.
    const incomplete = txRead.rows.find(({ values }) => REQUIRED_TRANSACTION_FIELDS.some((field) => blank(values?.[field])));
    if (incomplete) {
      throw new ImportCommitError('BLOCKED', `Лист Transactions, строка ${incomplete.rowNumber}: не заполнены обязательные поля. Исправьте или удалите строку и повторите импорт.`, { recoveryState: state, recoverable: false, reason: 'INCOMPLETE_TRANSACTION_ROW', rowNumber: incomplete.rowNumber,
        // Names of the non-empty columns only: a row that looks empty may hold an invisible character.
        columns: SHEET_SCHEMAS.Transactions.filter((header) => !blank(incomplete.rawValues?.[header] ?? incomplete.values?.[header])) });
    }
    const existing = fromTransactionRows(txRead.rows.map((row) => row.values));
    const priorLogs = await sheetsApi.readSheet('ImportLog');
    // W21: a Superseded row is an empty loser that is finished for good. It takes no part in choosing the
    // import of a file: otherwise, once the winner's row is deleted by hand, it would block a new import.
    // QUEUE-13 (W30): a Cancelled import is finished too, and the same file may be imported again after it.
    const isSameFile = ({ values }) => values.Bank === identity.bank && values.AccountID === identity.accountId && values.FileHash === identity.fileHash && !['Superseded', 'Cancelled'].includes(values.ImportStatus);
    const sameFile = priorLogs.rows.filter(isSameFile);
    // W4: several rows for one file are left by two tabs (or attempts) that registered at once.
    // The row with the smallest rowNumber is the import; the others are allowed only as empty
    // losers: Processing and without a single Transactions row under their ImportID.
    let fileLog = sameFile.length === 1 ? sameFile[0] : null;
    if (sameFile.length > 1) {
      const [candidate, ...others] = [...sameFile].sort((left, right) => left.rowNumber - right.rowNumber);
      const importIdsWithRows = new Set(existing.map((tx) => tx.importId));
      const emptyLosers = others.every(({ values }) => ['Processing', 'Superseded'].includes(values.ImportStatus) && !importIdsWithRows.has(values.ImportID));
      if (!emptyLosers) throw new ImportCommitError('CONFLICT', 'Для Bank, AccountID и FileHash найдено несколько записей ImportLog. Импорт остановлен.', { recoveryState: state });
      fileLog = candidate;
    }

    const byImportId = priorLogs.rows.filter(({ values }) => values.ImportID === prepared.importId);
    if (byImportId.length > 1) throw new ImportCommitError('CONFLICT', 'ImportID уже встречается в ImportLog более одного раза.', { recoveryState: state });
    let prior = byImportId;
    if (fileLog) {
      const matchingLog = fileLog;
      if (['Completed', 'CompletedWithWarnings'].includes(matchingLog.values.ImportStatus)) {
        if (sameFile.length > 1) {
          await supersedeLosers(sheetsApi, { winnerImportId: matchingLog.values.ImportID, isSameFile, txImportIds: new Set(existing.map((tx) => tx.importId)) });
        }
        return {
          importId: matchingLog.values.ImportID,
          importStatus: matchingLog.values.ImportStatus,
          importedCount: matchingLog.values.ImportedCount ?? 0,
          duplicateCount: matchingLog.values.DuplicateCount ?? 0,
          recoveryState: state,
          alreadyCompleted: true,
        };
      }
      if (matchingLog.values.ImportStatus !== 'Processing') {
        throw new ImportCommitError('CONFLICT', 'Найденная по Bank, AccountID и FileHash запись ImportLog не находится в состоянии Processing.', { recoveryState: state });
      }
      prior = [matchingLog];
      prepared.importId = matchingLog.values.ImportID;
      for (const draft of prepared.drafts) draft.importId = prepared.importId;
    }
    if (prior.length === 1 && ['Completed', 'CompletedWithWarnings'].includes(prior[0].values.ImportStatus)) {
      return {
        importId: prior[0].values.ImportID,
        importStatus: prior[0].values.ImportStatus,
        importedCount: prior[0].values.ImportedCount ?? 0,
        duplicateCount: prior[0].values.DuplicateCount ?? 0,
        recoveryState: state,
        alreadyCompleted: true,
      };
    }
    if (prior.length === 1 && prior[0].values.ImportStatus !== 'Processing') {
      throw new ImportCommitError('CONFLICT', 'Существующая запись ImportLog не находится в состоянии Processing.', { recoveryState: state });
    }
    // W5: the cache was computed for another ImportID (this attempt's own, before it adopted another
    // tab's row). Its transactions and log rows must not be written under the adopted ImportID.
    if (state.importId && state.importId !== prepared.importId) {
      for (const key of Object.keys(state)) delete state[key];
      state.createdAt = stamp;
    }
    if (prior.length === 1 && prior[0].values.ImportID !== ownImportId) {
      // W5: do not resume a fresh Processing row of another ImportID: its owner may still be writing.
      // Clock skew (CreatedAt in the future) counts as fresh; an unparsable CreatedAt does not block.
      const age = now.getTime() - Date.parse(prior[0].values.CreatedAt);
      if (age < RESUME_GRACE_MS) {
        throw new ImportCommitError('CONFLICT', 'Этот файл только что начали импортировать в другой вкладке или попытке. Подождите несколько минут, перезагрузите страницу и загрузите файл заново.', { recoveryState: state, recoverable: true });
      }
    }
    state.importId = prepared.importId;
    // W15: TransactionID depends only on the ImportID and the operation, not on this page's random
    // DraftIDs. After a reload, or on another device resuming the same ImportID, the same operation
    // gets the same ID, so rows already in the sheet are found by key instead of being written again.
    const idMap = await stableTransactionIds(prepared.drafts, prepared.importId);
    prepared.drafts = prepared.drafts.map((draft) => (idMap.has(draft.draftId) ? { ...draft, draftId: idMap.get(draft.draftId) } : draft));
    const userDuplicateDecisions = (preview.duplicates ?? []).map((record) => (idMap.has(record.draftId) ? { ...record, draftId: idMap.get(record.draftId) } : record));
    if (prior.length === 1) {
      // W15: CreatedAt sets the row timestamps; a cleared cell falls back to ImportDate (same moment at
      // registration), not to this device clock, so two devices build identical rows.
      state.createdAt = prior[0].values.CreatedAt || prior[0].values.ImportDate || state.createdAt;
      state.importLogProcessing = prior[0].values;
    }
    const existingForImport = existing.filter((tx) => tx.importId === prepared.importId);
    if (prior.length === 1 && existingForImport.length > 0) {
      // A Processing import with any committed Transactions is completed from
      // those rows only. Never append a second set from the newly uploaded preview.
      state.transactions = existingForImport;
      state.skipTransactionWrites = true;
    }
    if (existingForImport.length === 0) {
      // W9: nothing of this import is in Transactions yet, so everything derived from the sheet is
      // computed again from the current read: between attempts another import may have written the
      // same operations. TransactionIDs stay stable (W15: derived from ImportID and the operation). ChangeLog and
      // ImportDuplicates rows already written are reused by their keys; the registered ImportLog row
      // (importLogProcessing) is kept as written, its counters are replaced by the final status update.
      for (const key of ['externalDuplicates', 'possibleDuplicates', 'transactions', 'changeRows', 'duplicateRows', 'expectedFromPreview', 'ruleIds', 'ruleWarning']) delete state[key];
    }
    const stableNow = new Date(state.createdAt);

    if (!state.externalDuplicates) {
      // QUEUE-13 (W30): an Archived operation (cancelled import, or excluded as a duplicate) is not in the
      // books, so a new operation is never skipped because of it.
      // QUEUE-16 (W45): the exception is an operation the user excluded by hand. The same operation in another
      // statement (exact match only) is not written again, otherwise it would come back into the books.
      const excludedByUser = await loadExcludedByUser(sheetsApi, { transactions: txRead.rows, logs: priorLogs.rows, importId: prepared.importId });
      const duplicateCandidates = findDuplicates(prepared.drafts, existing.filter((tx) => tx.importId !== prepared.importId && (tx.status !== 'Archived' || excludedByUser.has(tx.transactionId))), { importId: prepared.importId, idFactory: newId })
        .filter((record) => record.matchMethod !== POSSIBLE_TIER || !excludedByUser.has(record.existingTransactionId));
      const chosen = chooseExternalDuplicates({ ...prepared, duplicates: duplicateCandidates, userDuplicateDecisions }, existing);
      // externalDuplicates: excluded from writing. possibleDuplicates: written, logged as Pending.
      state.externalDuplicates = chosen.excluded;
      state.possibleDuplicates = chosen.possible;
    }
    if (state.skipTransactionWrites && state.expectedFromPreview == null) {
      // W7: what this preview would write now, for the count check on a resume that writes nothing.
      state.expectedFromPreview = confirmDrafts({ ...prepared, duplicates: state.externalDuplicates }, { existing: existing.filter((tx) => tx.importId !== prepared.importId), now: stableNow }).transactions.length;
    }
    if (!state.transactions) {
      const confirmed = confirmDrafts({ ...prepared, duplicates: state.externalDuplicates }, { existing, now: stableNow });
      // QUEUE-20 (W69): rules set the category once, here. Nothing is written yet, so a failed read is safe to retry.
      const ruleSet = await loadImportRules(sheetsApi);
      state.ruleWarning = ruleSet.warning;
      state.ruleIds = applyRules(confirmed.transactions, ruleSet);
      const alreadyInThisImport = existing.filter((tx) => tx.importId === prepared.importId);
      const allById = new Map(alreadyInThisImport.map((tx) => [tx.transactionId, tx]));
      for (const tx of confirmed.transactions) allById.set(tx.transactionId, tx);
      state.transactions = [...allById.values()];
    }
    if (!state.changeRows) {
      const changeLogRead = await sheetsApi.readSheet('ChangeLog');
      const logged = changeLogRead.rows.map((row) => row.values);
      state.changeRows = await makeChangeRows(state.transactions, prepared.importId, state, state.createdAt, logged);
      state.changeRows.push(...await makeRuleRows(state.transactions, prepared.importId, state, state.createdAt, logged, new Map(prepared.drafts.map((draft) => [draft.draftId, draft.type]))));
    }
    if (!state.duplicateRows) {
      // W8: a possible duplicate is logged only for a draft that this import actually writes.
      // On a resume of rows written before W15 the IDs differ, so the pair points to the written row
      // with the same Fingerprint (one to one).
      const writtenIds = new Set(state.transactions.map((tx) => tx.transactionId));
      const fingerprintOf = new Map(prepared.drafts.map((draft) => [draft.draftId, draft.fingerprint]));
      const usedIds = new Set();
      const possible = [];
      const deferred = [];
      for (const record of state.possibleDuplicates ?? []) {
        if (writtenIds.has(record.draftId) && !usedIds.has(record.draftId)) { usedIds.add(record.draftId); possible.push(record); } else deferred.push(record);
      }
      for (const record of state.skipTransactionWrites ? deferred : []) {
        const tx = state.transactions.find((item) => !usedIds.has(item.transactionId) && item.fingerprint === fingerprintOf.get(record.draftId));
        if (!tx) continue;
        usedIds.add(tx.transactionId);
        possible.push({ ...record, draftId: tx.transactionId });
      }
      state.duplicateRows = await makeDuplicateRows(sheetsApi, [...state.externalDuplicates, ...possible], prepared.importId);
    }
    const excludedRows = state.duplicateRows.filter((row) => row.MatchMethod !== POSSIBLE_TIER);
    const possibleRows = state.duplicateRows.filter((row) => row.MatchMethod === POSSIBLE_TIER);
    if (!state.importLogProcessing) {
      const errorCount = prepared.report?.checks?.filter((item) => item.severity === 'error').length ?? 0;
      const warningCount = prepared.report?.checks?.filter((item) => item.severity === 'warning').length ?? 0;
      state.importLogProcessing = toImportLogRow({
        prepared,
        confirmed: { log: {
          importId: prepared.importId, importStatus: 'Processing', importedCount: state.transactions.length,
          duplicateCount: excludedRows.length, errorCount, warningCount,
        } },
        metadata: {
          bank: identity.bank, accountId: identity.accountId,
          filename: fileInfo.name ?? fileInfo.filename ?? null,
          fileHash: identity.fileHash,
          fileSize: fileInfo.size ?? fileInfo.fileSize ?? null,
          importDate: state.createdAt, createdAt: state.createdAt,
          parserVersion: parserVersionOf(fileInfo, preview.info),
          expected: {
            periodStart: preview.info?.periodStart,
            periodEnd: preview.info?.periodEnd,
            closingBalance: preview.info?.closingBalance,
            statementTotal: fileInfo.statementTotal,
          },
          statementTotal: statementTotalMinor(preview.info),
          statementBalance: preview.info?.closingBalance == null ? null : parseMinor(preview.info.closingBalance, { allowZero: true }),
          schemaVersion: SCHEMA_VERSION,
          expectedTransactionCount: preview.expected?.transactionCount ?? preview.info?.expectedTransactionCount ?? fileInfo.expectedTransactionCount ?? null,
          unrecognizedRowCount: (preview.rejected?.length ?? 0) + (preview.unmapped?.length ?? 0) + (preview.warnings?.length ?? 0),
        },
      });
    }

    // Register the import before writing financial rows. If a later sheet write
    // fails or the page reloads, Processing remains visible for reconciliation.
    await ensureRows(sheetsApi, 'ImportLog', [state.importLogProcessing]);
    state.registered = true;
    // W4: another tab may have registered the same file at the same time. Both re-read the
    // log after registering; only the row with the smallest rowNumber goes on to write.
    const logsNow = await sheetsApi.readSheet('ImportLog');
    const contenders = logsNow.rows.filter(isSameFile).sort((left, right) => left.rowNumber - right.rowNumber);
    if (contenders.length > 0 && contenders[0].values.ImportID !== prepared.importId) {
      // The cached state belongs to the losing ImportID: a retry must start from scratch.
      preview.commitState = undefined;
      throw new ImportCommitError('CONFLICT', 'Этот файл уже импортируется в другой вкладке или попытке. Перезагрузите страницу и загрузите файл заново.', { recoveryState: state, recoverable: true });
    }
    if (!state.skipTransactionWrites) {
      await ensureRows(sheetsApi, 'Transactions', toTransactionRows(state.transactions));
    }
    await ensureRows(sheetsApi, 'ChangeLog', state.changeRows);
    await ensureRows(sheetsApi, 'ImportDuplicates', state.duplicateRows ?? []);

    const afterTransactions = await sheetsApi.readSheet('Transactions');
    const writtenRows = afterTransactions.rows.filter(({ values }) => values.ImportID === prepared.importId);
    const importedCount = writtenRows.length;
    const resumeWarning = verifyWrittenTransactions(writtenRows, state, new Set(idMap.values()));
    const duplicateCount = excludedRows.length;
    const possibleDuplicateCount = possibleRows.length;
    const possibleWarning = possibleDuplicateCount > 0
      ? `Возможные дубликаты (та же дата и сумма, другое описание): ${possibleDuplicateCount}. Операции записаны, проверьте лист ImportDuplicates (решение Pending).`
      : null;
    const transactionWarnings = prepared.drafts.flatMap((draft) => draft.validationWarnings ?? []);
    const transactionErrors = prepared.drafts.flatMap((draft) => draft.validationErrors ?? []);
    const warningMessages = [...(prepared.report?.checks ?? []).filter((item) => item.severity === 'warning').map((item) => item.message), ...transactionWarnings, ...(prepared.warnings ?? []), possibleWarning, resumeWarning, state.ruleWarning].filter(Boolean);
    const errorMessages = [...(prepared.report?.checks ?? []).filter((item) => item.severity === 'error').map((item) => item.message), ...transactionErrors].filter(Boolean);
    const finalStatus = errorMessages.length > 0 || (prepared.rejected?.length ?? 0) > 0 || (prepared.unmapped?.length ?? 0) > 0 || warningMessages.length > 0
      ? 'CompletedWithWarnings' : 'Completed';
    const finalChanges = {
      ImportStatus: finalStatus, ImportedCount: importedCount, DuplicateCount: duplicateCount,
      ErrorCount: errorMessages.length,
      WarningCount: warningMessages.length,
      Warnings: formatWarnings([...(prepared.report?.checks ?? []).map((item) => item.message), ...transactionErrors, ...transactionWarnings, ...(prepared.warnings ?? []), possibleWarning, resumeWarning, state.ruleWarning].filter(Boolean)),
    };
    try {
      await sheetsApi.updateImportLogStatus(prepared.importId, finalChanges);
    } catch (error) {
      // W15: another device resuming the same import set the final status first. This device's rows
      // were found by key and verified above, so the import is complete; report it as such.
      if (error?.code !== 'IMPORT_STATUS_CONFLICT') throw error;
      const finished = (await sheetsApi.readSheet('ImportLog')).rows.filter(({ values }) => values.ImportID === prepared.importId);
      if (finished.length !== 1 || !['Completed', 'CompletedWithWarnings'].includes(finished[0].values.ImportStatus)) throw error;
      return {
        importId: prepared.importId, importStatus: finished[0].values.ImportStatus,
        importedCount: finished[0].values.ImportedCount ?? 0, duplicateCount: finished[0].values.DuplicateCount ?? 0,
        recoveryState: state, alreadyCompleted: true,
      };
    }
    // W21: only when this file has more than one ImportLog row; a single import costs no extra read.
    const supersededCount = contenders.length < 2 ? 0 : await supersedeLosers(sheetsApi, { winnerImportId: prepared.importId, isSameFile, txImportIds: new Set(afterTransactions.rows.map(({ values }) => values.ImportID)) });
    return { importId: prepared.importId, importStatus: finalStatus, importedCount, duplicateCount, possibleDuplicateCount, supersededCount, categorizedCount: writtenRows.filter(({ values }) => !blank(values.CategoryID)).length, ruleWarning: state.ruleWarning ?? null, recoveryState: state };
  } catch (error) {
    const code = error instanceof ImportCommitError ? error.code : mapError(error);
    const recoverable = RECOVERABLE_CONFLICTS.has(error?.code) ? true : null;
    const wrapped = error instanceof ImportCommitError ? error : new ImportCommitError(code, error?.message || 'Импорт не завершён.', { cause: error, recoveryState: state, recoverable });
    wrapped.recoveryState ??= state;
    // W20: where a bad cell is (sheet, row, column name; never its value), for the message on screen.
    const where = error?.details;
    if (error?.code === 'INVALID_SHEET_VALUE' && where && typeof where === 'object') {
      wrapped.rowNumber ??= Number.isSafeInteger(where.rowNumber) ? where.rowNumber : null;
      wrapped.sheetName ??= where.sheetName ?? null;
      wrapped.column ??= where.field ?? null;
    }
    throw wrapped;
  }
}
