// W17/W18: решения пользователя по возможным дубликатам (QUEUE-9).
//
// После W8 совпадение только по дате, сумме, валюте и направлению (MatchMethod Composite) не исключает
// операцию: она записывается, а пара попадает в ImportDuplicates с Decision Pending. Здесь пользователь решает:
// - «Не дубликат»: Decision NotDuplicate, операции не меняются.
// - «Дубликат» (вариант A владельца): новая операция не удаляется, её Status Confirmed -> Archived;
//   аналитика и список операций берут только Confirmed. Событие пишется в ChangeLog, затем Decision Duplicate.
//
// Порядок «операция -> ChangeLog -> решение» и проверка состояния на каждом шаге делают повтор после сбоя
// продолжением: уже Archived не меняется второй раз, событие с тем же ChangeID не дописывается, то же
// решение повторно — не ошибка. Сеть и токен этот модуль не знает: всё через sheetsApi.
import { stableUuid, IMPORT_LOCK_NAME } from './import-commit.js';

export const POSSIBLE_MATCH_METHOD = 'Composite';
export const DUPLICATE_DECISIONS = Object.freeze(['Duplicate', 'NotDuplicate']);

export class DuplicateReviewError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'DuplicateReviewError';
    this.code = code;
    // Технический код причины для сообщения на экране (без значений ячеек).
    this.reason = cause?.code ?? code;
  }
}

const text = (value) => (value == null ? '' : String(value));

/** Строка Transactions -> поля, нужные экрану. Без строки — null. */
function txView(values) {
  if (!values) return null;
  return {
    transactionId: text(values.TransactionID),
    date: text(values.Date),
    time: text(values.Time),
    bank: text(values.Bank),
    accountId: text(values.AccountID),
    description: text(values.Description),
    amount: values.Amount,
    currency: text(values.Currency),
    direction: text(values.Direction),
    status: text(values.Status),
    importId: text(values.ImportID),
    transferLinked: text(values.TransferID).trim() !== '',
  };
}

function byTransactionId(sheet) {
  const map = new Map();
  for (const { values } of sheet.rows) {
    const id = text(values.TransactionID);
    if (!id) continue;
    map.set(id, map.has(id) ? 'DUPLICATE_KEY' : values);
  }
  return map;
}

/**
 * Пары, ждущие решения: Composite + Pending. Порядок — как в листе.
 * newTx — операция, записанная этим импортом (DraftID), existingTx — та, что уже была в таблице.
 */
const FINISHED = new Set(['Completed', 'CompletedWithWarnings']);

/** ImportID завершённых импортов. Пару незавершённого (Processing) импорта не показываем и не решаем:
 * её строки ещё сверяет возобновление импорта, правка операции помешала бы ему. */
async function finishedImports(sheetsApi) {
  const log = await sheetsApi.readSheet('ImportLog');
  return new Set(log.rows.filter(({ values }) => FINISHED.has(values.ImportStatus)).map(({ values }) => text(values.ImportID)));
}

// QUEUE-13: a pair whose existing operation belongs to a cancelled import is moot: that operation is Archived.
async function cancelledImports(sheetsApi) {
  const log = await sheetsApi.readSheet('ImportLog');
  return new Set(log.rows.filter(({ values }) => values.ImportStatus === 'Cancelled').map(({ values }) => text(values.ImportID)));
}

export async function loadPossibleDuplicates(sheetsApi) {
  const duplicates = await sheetsApi.readSheet('ImportDuplicates');
  const transactions = await sheetsApi.readSheet('Transactions');
  const finished = await finishedImports(sheetsApi);
  const cancelled = await cancelledImports(sheetsApi);
  const txById = byTransactionId(transactions);
  const pick = (id) => { const found = txById.get(text(id)); return found && found !== 'DUPLICATE_KEY' ? found : null; };
  return duplicates.rows
    .filter(({ values }) => values.MatchMethod === POSSIBLE_MATCH_METHOD && values.Decision === 'Pending' && finished.has(text(values.ImportID)) && !cancelled.has(text(values.ExistingImportID)) &&
      // Ревью QUEUE-13, 3: существующая операция уже исключена (отмена её импорта начата) — пара не нужна.
      pick(values.ExistingTransactionID)?.Status !== 'Archived')
    .map(({ values }) => ({
      duplicateCheckId: text(values.DuplicateCheckID),
      importId: text(values.ImportID),
      existingImportId: text(values.ExistingImportID),
      newTx: txView(pick(values.DraftID)),
      existingTx: txView(pick(values.ExistingTransactionID)),
    }));
}

async function findPair(sheetsApi, duplicateCheckId) {
  const sheet = await sheetsApi.readSheet('ImportDuplicates');
  const matches = sheet.rows.filter(({ values }) => text(values.DuplicateCheckID) === duplicateCheckId);
  if (matches.length !== 1) {
    throw new DuplicateReviewError(matches.length ? 'CONFLICT' : 'NOT_FOUND', matches.length
      ? 'Пара встречается в ImportDuplicates несколько раз. Проверьте лист вручную.'
      : 'Пара не найдена в ImportDuplicates. Обновите список.');
  }
  const pair = matches[0].values;
  if (pair.MatchMethod !== POSSIBLE_MATCH_METHOD) {
    throw new DuplicateReviewError('NOT_POSSIBLE_DUPLICATE', 'Эта пара не является возможным дубликатом.');
  }
  return pair;
}

/** Status новой операции Confirmed -> Archived. Уже Archived — шаг выполнен раньше. */
async function archiveTransaction(sheetsApi, transactionId, changedAt) {
  const sheet = await sheetsApi.readSheet('Transactions');
  const matches = sheet.rows.filter(({ values }) => text(values.TransactionID) === transactionId);
  if (matches.length !== 1) {
    throw new DuplicateReviewError(matches.length ? 'CONFLICT' : 'TRANSACTION_NOT_FOUND', matches.length
      ? 'Операция встречается в Transactions несколько раз. Проверьте лист вручную.'
      : 'Новая операция этой пары не найдена в Transactions.');
  }
  const tx = matches[0].values;
  if (tx.Status === 'Archived') return { archived: false };
  if (text(tx.TransferID).trim()) {
    throw new DuplicateReviewError('TRANSFER_LINKED', 'Операция связана с переводом: сначала снимите связь в карточке операции.');
  }
  if (tx.Status !== 'Confirmed') {
    throw new DuplicateReviewError('STATUS_CONFLICT', 'Исключить можно только подтверждённую операцию.');
  }
  if (typeof tx.UpdatedAt !== 'string' || !tx.UpdatedAt) {
    throw new DuplicateReviewError('STATUS_CONFLICT', 'У операции пустой UpdatedAt: изменить её безопасно нельзя.');
  }
  await sheetsApi.updateRowOptimistic('Transactions', {
    keyColumn: 'TransactionID', keyValue: transactionId, expectedUpdatedAt: tx.UpdatedAt,
    changes: { Status: 'Archived', UpdatedAt: changedAt },
  });
  return { archived: true };
}

/** Событие ChangeLog о переводе в Archived; ключ детерминированный, повтор находит его и не дописывает. */
async function logArchive(sheetsApi, pair, changedAt) {
  const transactionId = text(pair.DraftID);
  const duplicateCheckId = text(pair.DuplicateCheckID);
  const changeId = await stableUuid(`pfa-change|${transactionId}|Archived|${duplicateCheckId}`);
  const current = await sheetsApi.readSheet('ChangeLog');
  if (current.rows.some(({ values }) => text(values.ChangeID) === changeId)) return;
  try {
  await sheetsApi.appendRowsBatch('ChangeLog', [{
    ChangeID: changeId, ChangeGroupID: await stableUuid(`pfa-dup-decision|${duplicateCheckId}`),
    EntityType: 'Transaction', EntityID: transactionId, TransactionID: transactionId,
    Field: 'Status', OldValue: 'Confirmed', NewValue: 'Archived', ChangeType: 'Update', ChangedAt: changedAt,
    ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: 'ImportDuplicate', RelatedEntityID: duplicateCheckId,
    Reason: `USER_MARKED_DUPLICATE of ${text(pair.ExistingTransactionID)}`,
  }]);
  } catch (error) {
    // appendRowsBatch проверяет ключ внутри очереди записи: параллельный вызов уже дописал это событие.
    if (error?.code !== 'DUPLICATE_KEY') throw error;
  }
}

/** «Не дубликат» для операции, которую незавершённый «Дубликат» уже исключил, запрещён: иначе она пропала бы молча. */
async function assertNotArchived(sheetsApi, transactionId) {
  const sheet = await sheetsApi.readSheet('Transactions');
  const tx = sheet.rows.find(({ values }) => text(values.TransactionID) === transactionId)?.values;
  if (tx?.Status === 'Archived') {
    throw new DuplicateReviewError('ALREADY_ARCHIVED', 'Новая операция уже исключена прошлой попыткой. Завершите решение кнопкой «Дубликат» или верните Status Confirmed в таблице.');
  }
}

/**
 * Записать решение по одной паре.
 * @returns {Promise<{ duplicateCheckId, decision, archived: boolean, alreadyDecided: boolean }>}
 */
export async function resolvePossibleDuplicate(options = {}) {
  // Одна вкладка браузера за раз: тот же замок, что у записи импорта (W13). Занят — решение не начинается.
  const locks = 'locks' in options ? options.locks : globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') return resolveUnlocked(options);
  let entered = false;
  try {
    return await locks.request(IMPORT_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      entered = true;
      if (!lock) throw new DuplicateReviewError('IN_PROGRESS', 'В другой вкладке сейчас идёт запись. Дождитесь её завершения и повторите.');
      return resolveUnlocked(options);
    });
  } catch (error) {
    if (entered) throw error;
    return resolveUnlocked(options);
  }
}

async function resolveUnlocked({ sheetsApi, duplicateCheckId, decision, now = new Date() } = {}) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof duplicateCheckId !== 'string' || !duplicateCheckId) throw new DuplicateReviewError('INVALID_INPUT', 'Не указана пара.');
  if (!DUPLICATE_DECISIONS.includes(decision)) throw new DuplicateReviewError('INVALID_INPUT', 'Неизвестное решение.');
  const changedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  try {
    const pair = await findPair(sheetsApi, duplicateCheckId);
    if (pair.Decision === decision) return { duplicateCheckId, decision, archived: false, alreadyDecided: true };
    if (pair.Decision !== 'Pending') {
      throw new DuplicateReviewError('DECISION_CONFLICT', 'По этой паре уже принято другое решение. Обновите список.');
    }
    if (!(await finishedImports(sheetsApi)).has(text(pair.ImportID))) {
      throw new DuplicateReviewError('IMPORT_NOT_FINISHED', 'Импорт этой пары ещё не завершён. Завершите его повторной загрузкой файла.');
    }
    if ((await cancelledImports(sheetsApi)).has(text(pair.ExistingImportID))) {
      throw new DuplicateReviewError('EXISTING_CANCELLED', 'Импорт второй операции этой пары отменён: решение больше не нужно. Обновите список.');
    }
    if (decision === 'Duplicate') {
      const existing = (await sheetsApi.readSheet('Transactions')).rows.find(({ values }) => text(values.TransactionID) === text(pair.ExistingTransactionID));
      if (existing?.values.Status === 'Archived') {
        throw new DuplicateReviewError('EXISTING_ARCHIVED', 'Вторая операция этой пары уже исключена: исключать новую нельзя. Обновите список.');
      }
    }
    let archived = false;
    if (decision === 'NotDuplicate') await assertNotArchived(sheetsApi, text(pair.DraftID));
    if (decision === 'Duplicate') {
      ({ archived } = await archiveTransaction(sheetsApi, text(pair.DraftID), changedAt));
      await logArchive(sheetsApi, pair, changedAt);
    }
    const result = await sheetsApi.updateDuplicateDecision(duplicateCheckId, { decision, reviewedAt: changedAt });
    return { duplicateCheckId, decision, archived, alreadyDecided: Boolean(result?.alreadyDecided) };
  } catch (error) {
    if (error instanceof DuplicateReviewError) throw error;
    const code = error?.code === 'DECISION_CONFLICT' ? 'DECISION_CONFLICT' : 'WRITE_FAILED';
    throw new DuplicateReviewError(code, code === 'DECISION_CONFLICT'
      ? 'По этой паре уже принято другое решение. Обновите список.'
      : 'Решение не сохранено. Обновите список и повторите.', { cause: error });
  }
}
