// QUEUE-16 (W43–W46): ручная правка операций — категория, комментарий, исключение из учёта и возврат.
//
// Порядок «ChangeLog -> операции», как у отмены импорта. До первой записи проверяется всё: операция одна,
// версия (UpdatedAt) та же, что видел пользователь, её импорт завершён и не отменён. Операции меняются одним
// пакетом. Ключи событий зависят от operationId, поэтому повтор после сбоя находит уже сделанное и продолжает.
// Событие могло записаться, а операция — нет (обрыв, конфликт). Такое событие в истории не показывается:
// js/change-history.js идёт от текущего значения назад по цепочке «стало -> было».
// Дата, сумма, счёт, направление и описание не меняются: они взяты из выписки. Сеть и вход модуль не знает.
//
// QUEUE-17 (W48–W52): тип операции, связь двух сторон перевода, покупка для возврата, отметка «проверено».
// Связь — одинаковый TransferID у обеих операций и строка Transfers. Порядок: ChangeLog -> строка Transfers
// со статусом NeedsReview -> одним запросом обе операции и Confirmed. Обрыв до последнего шага связи не создаёт,
// повтор её достраивает; снятие связи — тоже один запрос. Строка Transfers не удаляется, она получает Cancelled.
//
// QUEUE-18 (W56–W58): у строк «Наличных», внесённых вручную, меняются ещё сумма, дата и описание. Зачисление
// от снятия учитывается, только пока связано со своим снятием: без связи деньги посчитались бы дважды.
import { stableUuid, IMPORT_LOCK_NAME } from './import-commit.js';
import { cancelReason } from './import-cancel.js';
import { EDIT_REASON, EDITABLE_FIELDS, MANUAL_FIELDS, isUserExcluded, REVIEWED } from './change-history.js';
import { AMOUNT_LIMIT, DESCRIPTION_LIMIT, LEG_PREFIX, isAnyOpening, isCashLeg, isDay, isLegRow, isManualRow } from './cash-account.js';
import { isDepositLeg, legMatches } from './deposit-account.js';
import { normalizeDescription } from './normalizer.js';

export const COMMENT_LIMIT = 500;
export const TRANSFER_WINDOW_DAYS = 3;

/** Какие типы возможны при каждом направлении. Остальные (Investment и другие) приложение не меняет. */
export const TYPES_BY_DIRECTION = Object.freeze({ Debit: Object.freeze(['Expense', 'Transfer']), Credit: Object.freeze(['Income', 'Transfer', 'Refund']) });
/** Ключ связи зависит только от пары операций: повтор и возврат связи находят ту же строку Transfers. */
export const pairTransferId = (debitId, creditId) => `pair-${debitId}-${creditId}`;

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
  if (values?.Status === 'Archived' && isDepositLeg(values)) {
    return { code: 'CASH_LEG', message: 'Это сторона перевода на депозит, связь с которым снята. Чтобы вернуть её, откройте операцию на карте и переведите снова.' };
  }
  if (values?.Status === 'Archived' && isCashLeg(values)) {
    return { code: 'CASH_LEG', message: 'Это зачисление от снятия, связь с которым снята. Чтобы вернуть его, откройте снятие и переведите на «Наличные».' };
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
  if (!fields.length || fields.some((field) => ![...EDITABLE_FIELDS, ...MANUAL_FIELDS].includes(field) || typeof item.changes[field] !== 'string')) fail('Это поле менять нельзя.');
  if (Object.hasOwn(item.changes, 'Status') && !['Confirmed', 'Archived'].includes(item.changes.Status)) fail('Неизвестный статус операции.');
  if (Object.hasOwn(item.changes, 'RelationshipStatus') && !/^[A-Za-z]{0,20}$/.test(item.changes.RelationshipStatus)) fail('Неизвестная отметка проверки.');
  if (Object.hasOwn(item.changes, 'Comment') && item.changes.Comment.length > COMMENT_LIMIT) fail(`Комментарий длиннее ${COMMENT_LIMIT} знаков.`);
  if (Object.hasOwn(item.changes, 'Amount') && (!/^(0|[1-9]\d*)$/.test(item.changes.Amount) || Number(item.changes.Amount) > AMOUNT_LIMIT)) fail('Неверная сумма.');
  if (Object.hasOwn(item.changes, 'Date') && !isDay(item.changes.Date)) fail('Неверная дата.');
  if (Object.hasOwn(item.changes, 'Description') && (!item.changes.Description.trim() || item.changes.Description.length > DESCRIPTION_LIMIT)) fail(`Описание пустое или длиннее ${DESCRIPTION_LIMIT} знаков.`);
}

/** Сумма, дата и описание меняются только у строк, внесённых вручную: у остальных они из выписки. */
function checkManual(values, changes) {
  if (!MANUAL_FIELDS.some((field) => Object.hasOwn(changes, field))) return;
  if (!isManualRow(values)) throw new TransactionEditError('INVALID_INPUT', 'Сумма, дата и описание взяты из выписки и не меняются.');
  if (changes.Amount === '0' && !isAnyOpening(values)) throw new TransactionEditError('INVALID_INPUT', 'Сумма должна быть больше нуля.');
}

const day = (value) => Date.parse(`${text(value)}T00:00:00.000Z`) / 86_400_000;
const linkOf = (values) => text(values.TransferID).trim();

/** Могут ли две операции быть сторонами одного перевода. Тип здесь не проверяется. */
export function canPair(debit, credit) {
  return debit.Direction === 'Debit' && credit.Direction === 'Credit'
    && `${text(debit.Bank)}|${text(debit.AccountID)}` !== `${text(credit.Bank)}|${text(credit.AccountID)}`
    && Number.isSafeInteger(debit.Amount) && debit.Amount > 0 && debit.Amount === credit.Amount && debit.Currency === credit.Currency
    && Math.abs(day(debit.Date) - day(credit.Date)) <= TRANSFER_WINDOW_DAYS;
}
/** Может ли операция быть покупкой, за которую пришёл возврат. */
export const canRefund = (purchase, refund) => purchase.Type === 'Expense' && purchase.Status === 'Confirmed' && purchase.Currency === refund.Currency
  && text(purchase.Bank) === text(refund.Bank) && text(purchase.AccountID) === text(refund.AccountID) && day(purchase.Date) <= day(refund.Date);

/**
 * Проверить, что после правки таблица останется согласованной. plan — [{ values, next }], all — все строки Transactions.
 * Возвращает связи, которые нужно записать: [{ transferId, status, debit, credit }].
 */
function checkPlan(plan, all) {
  const fail = (code, message) => { throw new TransactionEditError(code, message); };
  const linked = new Map();
  const unlinked = new Set();
  for (const { values, next, changes } of plan) {
    const before = linkOf(values);
    const after = linkOf(next);
    if (isAnyOpening(values) && (next.Status !== 'Confirmed' || after || next.Type !== values.Type)) fail('CASH_OPENING', 'Остаток на начало нельзя исключить. Измените его сумму.');
    if (before && before === after && (next.Status === 'Archived' || next.Type !== values.Type)) fail('TRANSFER_LINKED', 'Операция связана с переводом. Сначала снимите связь.');
    if (before !== after) {
      if (before) unlinked.add(before);
      if (after) linked.set(after, [...(linked.get(after) ?? []), { before, next }]);
    }
    if (isLegRow(values) && (next.Status === 'Confirmed') !== Boolean(after)) fail('CASH_LEG', isDepositLeg(values) ? 'Сторона депозита учитывается только вместе со своей операцией на карте.' : 'Зачисление на «Наличные» учитывается только вместе со своим снятием.');
    if (next.Type !== values.Type && ![values.Type, next.Type].every((type) => TYPES_BY_DIRECTION[values.Direction]?.includes(type))) fail('INVALID_INPUT', 'Такой тип не подходит к этой операции.');
    const typed = Object.hasOwn(changes, 'Type');
    if ((typed || changes.CategoryID) && text(next.CategoryID) && !['Expense', 'Income'].includes(next.Type)) fail('INVALID_INPUT', 'Категория есть только у расходов и доходов.');
    if ((typed || changes.RelatedTransactionID) && text(next.RelatedTransactionID)) {
      if (next.Type !== 'Refund') fail('INVALID_INPUT', 'Покупку можно указать только у возврата.');
      const purchase = all.find((row) => text(row.TransactionID) === text(next.RelatedTransactionID));
      const changed = plan.find((entry) => text(entry.values.TransactionID) === text(next.RelatedTransactionID))?.next;
      if (text(next.RelatedTransactionID) !== text(values.RelatedTransactionID) && (!purchase || !canRefund(changed ?? purchase, next))) fail('PURCHASE_CONFLICT', 'Эту покупку нельзя выбрать для возврата. Обновите список.');
    }
  }
  for (const id of unlinked) {
    const rest = all.filter((row) => linkOf(row) === id && !plan.some((entry) => entry.values === row && linkOf(entry.next) !== id));
    if (rest.length) fail('TRANSFER_LINKED', 'Связь снимается сразу у обеих операций. Обновите список и повторите.');
  }
  const result = [...unlinked].map((transferId) => ({ transferId, status: 'Cancelled' }));
  for (const [transferId, sides] of linked) {
    const debit = sides.find(({ next }) => next.Direction === 'Debit')?.next;
    const credit = sides.find(({ next }) => next.Direction === 'Credit')?.next;
    const ok = sides.length === 2 && debit && credit && sides.every(({ before, next }) => !before && next.Type === 'Transfer' && next.Status === 'Confirmed')
      && (!isCashLeg(credit) || text(credit.TransactionID) === `${LEG_PREFIX}${text(debit.TransactionID)}`) && legMatches(debit, credit) && canPair(debit, credit) && transferId === pairTransferId(text(debit.TransactionID), text(credit.TransactionID));
    if (!ok) fail('PAIR_CONFLICT', 'Эти операции нельзя связать как перевод. Обновите список.');
    result.push({ transferId, status: 'Confirmed', debit, credit });
  }
  return result;
}

/**
 * Изменить операции одним действием.
 * @param {Object} options
 * @param {{ transactionId: string, expectedUpdatedAt: string, changes: Object, reason?: string }[]} options.items
 * @param {string} options.operationId  один на действие; повтор после сбоя передаёт тот же
 * @param {string|Date} options.now     время действия; при повторе — то же самое
 * @returns {Promise<{ changedAt: string, transactions: Object[], events: Object[] }>} строки Transactions после записи и события
 */
export const editTransactions = async (options = {}) => withEditLock(options, editUnlocked);

/** Выполнить запись под общим замком. */
export async function withEditLock(options, run) {
  // Одна вкладка за раз: тот же замок, что у импорта, его отмены и решений по дубликатам.
  const locks = 'locks' in options ? options.locks : globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') return run(options);
  let entered = false;
  try {
    return await locks.request(IMPORT_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true;
      if (!lock) throw new TransactionEditError('IN_PROGRESS', 'В другой вкладке сейчас идёт запись. Дождитесь её завершения и повторите.');
      return run(options);
    });
  } catch (error) {
    if (entered) throw error;
    return run(options);
  }
}

export async function editUnlocked({ sheetsApi, items, reason = EDIT_REASON.MANUAL, operationId, now = new Date() } = {}) {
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

    const plan = [];
    for (const item of items) {
      const found = transactions.rows.filter(({ values }) => text(values.TransactionID) === item.transactionId);
      if (found.length !== 1) throw new TransactionEditError('CONFLICT', found.length ? 'Операция встречается в таблице несколько раз. Проверьте лист Transactions.' : 'Операции больше нет в таблице. Обновите список.');
      const { values } = found[0];
      checkManual(values, item.changes);
      const done = values.UpdatedAt === changedAt && Object.entries(item.changes).every(([field, value]) => text(values[field]) === value);
      if (!done) {
        if (values.UpdatedAt !== item.expectedUpdatedAt) throw new TransactionEditError('CONFLICT', 'Операцию успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
        const block = editBlock(values, { imports, events: log });
        // Связь со снятием возвращает зачисление в учёт; что пара верная, проверит checkPlan.
        if (block && !(block.code === 'CASH_LEG' && item.changes.TransferID)) throw new TransactionEditError(block.code, block.message);
        plan.push({ values, changes: item.changes, next: { ...values, ...item.changes, ...(item.changes.Amount ? { Amount: Number(item.changes.Amount) } : {}) } });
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

    const links = checkPlan(plan, transactions.rows.map((row) => row.values));
    const known = links.length ? (await sheetsApi.readSheet('Transfers')).rows.map((row) => row.values) : [];
    // Событие о самой связи: без TransactionID, чтобы не смешивать его с историей операции.
    for (const { transferId, status } of links) {
      const changeId = await stableUuid(`pfa-edit|${operationId}|${transferId}|Transfer`);
      if (knownIds.has(changeId)) continue;
      events.push({
        ChangeID: changeId, ChangeGroupID: groupId, EntityType: 'Transfer', EntityID: transferId, TransactionID: '',
        Field: 'Status', OldValue: status === 'Cancelled' ? 'Confirmed' : '', NewValue: status, ChangeType: status === 'Cancelled' ? 'Unlink' : 'Link', ChangedAt: changedAt,
        ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: reason,
      });
    }

    if (events.length) await sheetsApi.appendRowsBatch('ChangeLog', events);
    const missing = links.filter((link) => link.status === 'Confirmed' && !known.some((row) => text(row.TransferID) === link.transferId));
    if (missing.length) {
      await sheetsApi.appendRowsBatch('Transfers', missing.map(({ transferId, debit, credit }) => ({
        TransferID: transferId, FromTransactionID: text(debit.TransactionID), ToTransactionID: text(credit.TransactionID), Amount: debit.Amount, Currency: debit.Currency,
        Status: 'NeedsReview', ConfirmedAt: '', ConfirmedBy: '', CreatedAt: changedAt, UpdatedAt: changedAt,
      })));
    }
    const transfers = links.filter((link) => link.status === 'Confirmed' || known.some((row) => text(row.TransferID) === link.transferId)).map(({ transferId, status }) => ({ transferId, status }));
    const writes = items.map((item) => (Object.hasOwn(item.changes, 'Description') ? { ...item, changes: { ...item.changes, NormalizedDescription: normalizeDescription(item.changes.Description) } } : item));
    const result = await sheetsApi.updateTransactionsBatch(writes, { changedAt, transfers });
    const ids = new Set(items.map((item) => item.transactionId));
    return {
      changedAt,
      transactions: result.rows.filter(({ values }) => ids.has(text(values.TransactionID))).map((row) => row.values),
      events: [...log.filter((event) => event.ChangeGroupID === groupId), ...events],
    };
  } catch (error) {
    throw toEditError(error);
  }
}

/** Ошибка таблицы -> понятное сообщение. */
export function toEditError(error) {
  if (error instanceof TransactionEditError) return error;
  if (['VERSION_CONFLICT', 'ROW_MOVED_CONFLICT'].includes(error?.code)) {
    return new TransactionEditError('CONFLICT', 'Таблица изменилась во время записи. Данные не изменены. Обновите список и повторите.', { cause: error });
  }
  return new TransactionEditError('FAILED', 'Не удалось подтвердить запись. Нажмите «Повторить»: она продолжится с того же места.', { cause: error });
}
