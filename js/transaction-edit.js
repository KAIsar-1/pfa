// QUEUE-16 (W43–W46): ручная правка операций — категория, комментарий, исключение из учёта и возврат.
//
// Порядок «ChangeLog -> операции», как у отмены импорта. До первой записи проверяется всё: операция одна,
// версия (UpdatedAt) та же, что видел пользователь, её импорт завершён и не отменён. Операции меняются одним
// пакетом. Ключи событий зависят от operationId, поэтому повтор после сбоя находит уже сделанное и продолжает.
// Событие могло записаться, а операция — нет (обрыв, конфликт). Такое событие в истории не показывается:
// js/change-history.js идёт от текущего значения назад по цепочке «стало -> было».
// Дата, сумма, счёт и описание не меняются: они взяты из выписки. Сеть и вход модуль не знает.
import { stableUuid, IMPORT_LOCK_NAME } from './import-commit.js';
import { cancelReason } from './import-cancel.js';
import { EDIT_REASON, EDITABLE_FIELDS, isUserExcluded } from './change-history.js';

export const COMMENT_LIMIT = 500;

const FINISHED = new Set(['Completed', 'CompletedWithWarnings']);
const REASONS = new Set(Object.values(EDIT_REASON));
const text = (value) => (value == null ? '' : String(value));

export class TransactionEditError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TransactionEditError';
    this.code = code;
    this.reason = cause?.code ?? code; // технический код для сообщения на экране, без значений ячеек
    // Повтор с тем же operationId безопасен: он продолжит с того же места.
    this.retryable = code === 'FAILED' || code === 'IN_PROGRESS';
  }
}

/** Почему операцию сейчас нельзя менять; null — можно. */
export function editBlock(values, { imports, events }) {
  const importId = text(values?.ImportID);
  if (importId) {
    const own = imports.filter((entry) => text(entry.ImportID) === importId);
    if (own.some((entry) => entry.ImportStatus === 'Processing')) return { code: 'IMPORT_NOT_FINISHED', message: 'Импорт этой выписки не завершён. Загрузите тот же файл ещё раз, потом меняйте операцию.' };
    if (own.some((entry) => entry.ImportStatus === 'Cancelled')) return { code: 'IMPORT_CANCELLED', message: 'Импорт этой выписки отменён, поэтому операция не меняется.' };
    if (own.some((entry) => FINISHED.has(entry.ImportStatus)) && events.some((event) => event.Reason === cancelReason(importId))) {
      return { code: 'CANCEL_PENDING', message: 'Отмена импорта этой выписки не доведена до конца. Завершите её в разделе «Импорт».' };
    }
  }
  if (values?.Status === 'Archived' && !isUserExcluded(values, events)) {
    return { code: 'NOT_USER_EXCLUDED', message: 'Операция исключена как дубликат. Если её вернуть, сумма посчитается дважды.' };
  }
  return null;
}

function checkItem(item) {
  const fail = (message) => { throw new TransactionEditError('INVALID_INPUT', message); };
  if (!item || typeof item.transactionId !== 'string' || !item.transactionId) fail('Не указана операция.');
  if (typeof item.expectedUpdatedAt !== 'string' || !item.expectedUpdatedAt) fail('У операции пустое время изменения (UpdatedAt): менять её небезопасно.');
  const fields = Object.keys(item.changes ?? {});
  if (!fields.length || fields.some((field) => !EDITABLE_FIELDS.includes(field) || typeof item.changes[field] !== 'string')) fail('Это поле менять нельзя.');
  if (Object.hasOwn(item.changes, 'Status') && !['Confirmed', 'Archived'].includes(item.changes.Status)) fail('Неизвестный статус операции.');
  if (Object.hasOwn(item.changes, 'Comment') && item.changes.Comment.length > COMMENT_LIMIT) fail(`Комментарий длиннее ${COMMENT_LIMIT} знаков.`);
}

/**
 * Изменить операции одним действием.
 * @param {Object} options
 * @param {{ transactionId: string, expectedUpdatedAt: string, changes: Object, reason?: string }[]} options.items
 * @param {string} options.operationId  один на действие; повтор после сбоя передаёт тот же
 * @param {string|Date} options.now     время действия; при повторе — то же самое
 * @returns {Promise<{ changedAt: string, transactions: Object[], events: Object[] }>} строки Transactions после записи и события
 */
export async function editTransactions(options = {}) {
  // Одна вкладка за раз: тот же замок, что у импорта, его отмены и решений по дубликатам.
  const locks = 'locks' in options ? options.locks : globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') return editUnlocked(options);
  let entered = false;
  try {
    return await locks.request(IMPORT_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true;
      if (!lock) throw new TransactionEditError('IN_PROGRESS', 'В другой вкладке сейчас идёт запись. Дождитесь её завершения и повторите.');
      return editUnlocked(options);
    });
  } catch (error) {
    if (entered) throw error;
    return editUnlocked(options);
  }
}

async function editUnlocked({ sheetsApi, items, reason = EDIT_REASON.MANUAL, operationId, now = new Date() } = {}) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof operationId !== 'string' || !operationId) throw new TransactionEditError('INVALID_INPUT', 'Не указано действие.');
  if (!Array.isArray(items) || !items.length) throw new TransactionEditError('INVALID_INPUT', 'Не выбрано ни одной операции.');
  items.forEach(checkItem);
  if (new Set(items.map((item) => item.transactionId)).size !== items.length) throw new TransactionEditError('INVALID_INPUT', 'Операция выбрана дважды.');
  if ([reason, ...items.map((item) => item.reason ?? reason)].some((value) => !REASONS.has(value))) throw new TransactionEditError('INVALID_INPUT', 'Неизвестная причина изменения.');
  const changedAt = (now instanceof Date ? now : new Date(now)).toISOString();

  try {
    const transactions = await sheetsApi.readSheet('Transactions');
    const imports = (await sheetsApi.readSheet('ImportLog')).rows.map((row) => row.values);
    const log = (await sheetsApi.readSheet('ChangeLog')).rows.map((row) => row.values);
    const knownIds = new Set(log.map((event) => text(event.ChangeID)));
    const events = [];
    const groupId = await stableUuid(`pfa-edit-group|${operationId}`);

    for (const item of items) {
      const found = transactions.rows.filter(({ values }) => text(values.TransactionID) === item.transactionId);
      if (found.length !== 1) throw new TransactionEditError('CONFLICT', found.length ? 'Операция встречается в таблице несколько раз. Проверьте лист Transactions.' : 'Операции больше нет в таблице. Обновите список.');
      const { values } = found[0];
      const done = values.UpdatedAt === changedAt && Object.entries(item.changes).every(([field, value]) => text(values[field]) === value);
      if (!done) {
        if (values.UpdatedAt !== item.expectedUpdatedAt) throw new TransactionEditError('CONFLICT', 'Операцию успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
        const block = editBlock(values, { imports, events: log });
        if (block) throw new TransactionEditError(block.code, block.message);
        if (item.changes.Status === 'Archived' && text(values.TransferID).trim()) throw new TransactionEditError('TRANSFER_LINKED', 'Операция связана с переводом. Сначала снимите связь.');
        if (item.changes.CategoryID && !['Expense', 'Income'].includes(values.Type)) throw new TransactionEditError('INVALID_INPUT', 'Категория есть только у расходов и доходов.');
      }
      for (const [field, value] of Object.entries(item.changes)) {
        const changeId = await stableUuid(`pfa-edit|${operationId}|${item.transactionId}|${field}`);
        if (knownIds.has(changeId) || done || text(values[field]) === value) continue;
        events.push({
          ChangeID: changeId, ChangeGroupID: groupId, EntityType: 'Transaction', EntityID: item.transactionId, TransactionID: item.transactionId,
          Field: field, OldValue: text(values[field]), NewValue: value, ChangeType: 'Update', ChangedAt: changedAt,
          ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: item.reason ?? reason,
        });
      }
    }

    if (events.length) await sheetsApi.appendRowsBatch('ChangeLog', events);
    const result = await sheetsApi.updateTransactionsBatch(items, { changedAt });
    const ids = new Set(items.map((item) => item.transactionId));
    return {
      changedAt,
      transactions: result.rows.filter(({ values }) => ids.has(text(values.TransactionID))).map((row) => row.values),
      events: [...log.filter((event) => event.ChangeGroupID === groupId), ...events],
    };
  } catch (error) {
    if (error instanceof TransactionEditError) throw error;
    if (['VERSION_CONFLICT', 'ROW_MOVED_CONFLICT'].includes(error?.code)) {
      throw new TransactionEditError('CONFLICT', 'Таблица изменилась во время записи. Операции не изменены. Обновите список и повторите.', { cause: error });
    }
    throw new TransactionEditError('FAILED', 'Не удалось подтвердить запись. Нажмите «Повторить»: она продолжится с того же места.', { cause: error });
  }
}
