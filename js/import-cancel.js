// QUEUE-13 (W29): отмена подтверждённого импорта (S6). Ничего не удаляется.
//
// Отмена: операции импорта со Status Confirmed становятся Archived (список операций и подсчёты берут
// только Confirmed), на каждую пишется событие в ChangeLog, строка ImportLog получает статус Cancelled.
// Порядок «ChangeLog -> операции -> ImportLog» и проверка состояния на каждом шаге делают повтор после сбоя
// продолжением: события с теми же ChangeID не дописываются, уже Archived не меняется второй раз,
// Cancelled ставится, только когда у импорта не осталось ни одной Confirmed операции.
//
// Отмена запрещена, если без неё что-то пропадёт молча:
// - более поздний импорт не записал операцию как точный дубль операции этого импорта (или пользователь
//   исключил «Дубликат» по паре с операцией этого импорта) — после отмены её не останется нигде;
// - операция импорта связана с переводом (TransferID).
// Сеть и токен этот модуль не знает: всё через sheetsApi.
import { stableUuid, IMPORT_LOCK_NAME, WARNINGS_LIMIT } from './import-commit.js';
import { REVIEWED, isRuleCategory, isRuleField } from './change-history.js';

export const RECENT_IMPORTS_LIMIT = 10;
const FINISHED = new Set(['Completed', 'CompletedWithWarnings']);
const LISTED = new Set([...FINISHED, 'Cancelled']);
// Импорты, которые больше ни на что не опираются: их записи о дублях не держат чужую отмену.
const INACTIVE = new Set(['Cancelled', 'Superseded']);

export class ImportCancelError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImportCancelError';
    this.code = code;
    // Технический код причины для сообщения на экране (без значений ячеек).
    this.reason = cause?.code ?? code;
  }
}

const text = (value) => (value == null ? '' : String(value));
export const cancelReason = (importId) => `Отмена импорта ${importId}`;

function describe({ log, transactions, duplicates, changeLog }) {
  const statusById = new Map(log.rows.map(({ values }) => [text(values.ImportID), text(values.ImportStatus)]));
  const logById = new Map(log.rows.map(({ values }) => [text(values.ImportID), values]));
  const archivedIds = new Set(transactions.rows.filter(({ values }) => values.Status === 'Archived').map(({ values }) => text(values.TransactionID)));
  const retyped = new Set(changeLog.rows.filter(({ values }) => values.Field === 'Type' && text(values.Reason).startsWith('USER_')).map(({ values }) => text(values.TransactionID)));
  const byRule = new Map();
  for (const { values } of changeLog.rows) if (values.Field === 'CategoryID' || values.Field === 'RelationshipStatus') byRule.set(text(values.TransactionID), [...(byRule.get(text(values.TransactionID)) ?? []), values]);
  const label = (values) => [text(values?.Filename) || 'без имени файла', text(values?.ImportDate).slice(0, 10)].filter(Boolean).join(', ');
  return log.rows
    .filter(({ values }) => LISTED.has(text(values.ImportStatus)))
    .sort((left, right) => right.rowNumber - left.rowNumber)
    .map(({ values }) => {
      const importId = text(values.ImportID);
      const status = text(values.ImportStatus);
      const own = transactions.rows.filter((row) => text(row.values.ImportID) === importId);
      const confirmed = own.filter((row) => row.values.Status === 'Confirmed');
      const cancelPending = FINISHED.has(status) && changeLog.rows.some((row) => text(row.values.Reason) === cancelReason(importId));
      let block = null;
      if (FINISHED.has(status)) {
        // Ревью QUEUE-13, 1: незавершённый импорт того же счёта мог уже пропустить операции как дубли этого,
        // а записи ImportDuplicates ещё не сделать. Пока он не доведён до конца, отмена запрещена.
        const processing = log.rows.find(({ values: other }) => text(other.ImportStatus) === 'Processing' &&
          text(other.ImportID) !== importId && text(other.Bank) === text(values.Bank) && text(other.AccountID) === text(values.AccountID));
        // Ревью QUEUE-13, 2: пара Composite, чья новая операция уже Archived, — решение «Дубликат» начато.
        const dependent = duplicates.rows.find(({ values: pair }) => text(pair.ExistingImportID) === importId &&
          text(pair.ImportID) !== importId && !INACTIVE.has(statusById.get(text(pair.ImportID)) ?? '') &&
          (pair.MatchMethod !== 'Composite' || pair.Decision === 'Duplicate' || archivedIds.has(text(pair.DraftID))));
        if (processing) {
          block = { code: 'IMPORT_IN_PROGRESS', message: `Импорт по этому счёту не завершён (${label(processing.values)}). Сначала доведите его до конца повторной загрузкой файла.` };
        } else if (dependent) {
          block = { code: 'LATER_IMPORT_DEPENDS', message: `Более поздний импорт (${label(logById.get(text(dependent.values.ImportID)))}) не записал операции как дубли операций этого импорта. Сначала отмените его.` };
        } else if (confirmed.some((row) => text(row.values.TransferID).trim())) {
          block = { code: 'TRANSFER_LINKED', message: 'Операция этого импорта связана с переводом. Сначала снимите связь в карточке операции.' };
        }
      }
      return {
        importId,
        filename: text(values.Filename),
        importDate: text(values.ImportDate),
        periodStart: text(values.PeriodStart),
        periodEnd: text(values.PeriodEnd),
        status,
        operationCount: confirmed.length,
        archivedCount: own.length - confirmed.length,
        // QUEUE-16, 17: эти поля внесены пользователем; смена типа видна только в истории. QUEUE-20: категорию могло поставить правило
        editedCount: confirmed.filter(({ values: own }) => (text(own.CategoryID) && !isRuleCategory(own, byRule.get(text(own.TransactionID)) ?? [])) || text(own.Comment) || text(own.RelatedTransactionID) || (text(own.RelationshipStatus) === REVIEWED && !isRuleField(own, byRule.get(text(own.TransactionID)) ?? [], 'RelationshipStatus')) || retyped.has(text(own.TransactionID))).length,
        cancelPending,
        canCancel: FINISHED.has(status) && !block,
        block,
      };
    });
}

async function readAll(sheetsApi) {
  const log = await sheetsApi.readSheet('ImportLog');
  const transactions = await sheetsApi.readSheet('Transactions');
  const duplicates = await sheetsApi.readSheet('ImportDuplicates');
  const changeLog = await sheetsApi.readSheet('ChangeLog');
  return { log, transactions, duplicates, changeLog };
}

/** Последние завершённые и отменённые импорты, новые сверху, с причиной запрета отмены. */
export async function loadRecentImports(sheetsApi, { limit = RECENT_IMPORTS_LIMIT } = {}) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  return describe(await readAll(sheetsApi)).slice(0, limit);
}

/**
 * Отменить импорт. Повтор после сбоя продолжает с того же места.
 * @returns {Promise<{ importId, archivedCount: number, alreadyCancelled: boolean }>}
 */
export async function cancelImport(options = {}) {
  // Одна вкладка браузера за раз: тот же замок, что у записи импорта (W13). Занят — отмена не начинается.
  const locks = 'locks' in options ? options.locks : globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') return cancelUnlocked(options);
  let entered = false;
  try {
    return await locks.request(IMPORT_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true;
      if (!lock) throw new ImportCancelError('IN_PROGRESS', 'В другой вкладке сейчас идёт запись. Дождитесь её завершения и повторите.');
      return cancelUnlocked(options);
    });
  } catch (error) {
    if (entered) throw error;
    return cancelUnlocked(options);
  }
}

async function cancelUnlocked({ sheetsApi, importId, now = new Date() } = {}) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof importId !== 'string' || !importId) throw new ImportCancelError('INVALID_INPUT', 'Не указан импорт.');
  try {
    const sheets = await readAll(sheetsApi);
    const matches = sheets.log.rows.filter(({ values }) => text(values.ImportID) === importId);
    if (matches.length !== 1) {
      throw new ImportCancelError(matches.length ? 'CONFLICT' : 'NOT_FOUND', matches.length
        ? 'Импорт встречается в ImportLog несколько раз. Проверьте лист вручную.'
        : 'Импорт не найден в ImportLog. Обновите список.');
    }
    const entry = describe(sheets).find((item) => item.importId === importId);
    if (entry?.status === 'Cancelled') return { importId, archivedCount: 0, alreadyCancelled: true };
    if (!entry || !FINISHED.has(entry.status)) {
      throw new ImportCancelError('NOT_FINISHED', 'Отменить можно только завершённый импорт.');
    }
    if (entry.block) throw new ImportCancelError(entry.block.code, entry.block.message);

    // Время прошлой незавершённой попытки сохраняется: повтор пишет те же значения.
    const earlier = sheets.changeLog.rows.filter(({ values }) => text(values.Reason) === cancelReason(importId));
    const changedAt = text(earlier[0]?.values.ChangedAt) || (now instanceof Date ? now : new Date(now)).toISOString();

    // 1. События ChangeLog для всех ещё подтверждённых операций (ключ детерминированный).
    const confirmed = sheets.transactions.rows.filter(({ values }) => text(values.ImportID) === importId && values.Status === 'Confirmed');
    const knownChangeIds = new Set(sheets.changeLog.rows.map(({ values }) => text(values.ChangeID)));
    const groupId = await stableUuid(`pfa-cancel-group|${importId}`);
    const events = [];
    for (const { values } of confirmed) {
      const transactionId = text(values.TransactionID);
      const changeId = await stableUuid(`pfa-cancel|${importId}|${transactionId}`);
      if (knownChangeIds.has(changeId)) continue;
      events.push({
        ChangeID: changeId, ChangeGroupID: groupId, EntityType: 'Transaction', EntityID: transactionId, TransactionID: transactionId,
        Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', ChangeType: 'Update', ChangedAt: changedAt,
        ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: 'Import', RelatedEntityID: importId,
        Reason: cancelReason(importId),
      });
    }
    if (events.length) {
      try {
        await sheetsApi.appendRowsBatch('ChangeLog', events);
      } catch (error) {
        if (error?.code !== 'DUPLICATE_KEY') throw error;
        // Параллельная попытка дописала часть событий: перечитываем и дописываем только недостающие.
        const fresh = new Set((await sheetsApi.readSheet('ChangeLog')).rows.map(({ values }) => text(values.ChangeID)));
        const missing = events.filter((event) => !fresh.has(event.ChangeID));
        if (missing.length) await sheetsApi.appendRowsBatch('ChangeLog', missing);
      }
    }

    // 2. Операции: Confirmed -> Archived одним пакетом с проверкой до и после.
    const archived = await sheetsApi.archiveImportTransactions(importId, { changedAt });

    // 3. ImportLog -> Cancelled, только если не осталось ни одной подтверждённой операции импорта.
    const check = await sheetsApi.readSheet('Transactions');
    if (check.rows.some(({ values }) => text(values.ImportID) === importId && values.Status === 'Confirmed')) {
      throw new ImportCancelError('CONFLICT', 'Не все операции импорта отмечены. Обновите список и повторите отмену.');
    }
    const oldWarnings = text(matches[0].values.Warnings);
    const warnings = [`Отменён ${changedAt}`, oldWarnings].filter(Boolean).join('\n').slice(0, WARNINGS_LIMIT);
    await sheetsApi.cancelImportLog(importId, { warnings });
    return { importId, archivedCount: archived?.archivedCount ?? 0, alreadyCancelled: false };
  } catch (error) {
    if (error instanceof ImportCancelError) throw error;
    throw new ImportCancelError('FAILED', 'Не удалось отменить импорт. Обновите список и повторите: отмена продолжится с того же места.', { cause: error });
  }
}
