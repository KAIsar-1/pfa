// QUEUE-18 (W56–W58): запись новых строк счёта «Наличные» — остаток на начало, трата, зачисление от снятия.
//
// Порядок прежний: ChangeLog -> данные -> проверка чтением. Ключ новой строки известен до записи, поэтому двойное
// нажатие и повтор после сбоя находят уже записанную строку и второй не создают.
// Зачисление от снятия сначала пишется исключённым из учёта (Archived) и попадает в остаток одним запросом вместе
// со связью (js/transaction-edit.js). Обрыв на любом шаге лишних денег на счёте не оставляет.
// Сеть и вход модуль не знает: всё через sheetsApi.
import { stableUuid } from './import-commit.js';
import { normalizeDescription } from './normalizer.js';
import { EDIT_REASON, REVIEWED } from './change-history.js';
import { TransactionEditError, editUnlocked, pairTransferId, toEditError, withEditLock } from './transaction-edit.js';
import {
  AMOUNT_LIMIT, CASH_ACCOUNT_ID, CASH_BANK, CASH_CURRENCY, DESCRIPTION_LIMIT, LEG_PREFIX, OPENING_ID, OPENING_TYPE, SPENDING_PREFIX, isCashRow, isDay, isOpening,
} from './cash-account.js';

const text = (value) => (value == null ? '' : String(value));
const stamp = (now) => (now instanceof Date ? now : new Date(now)).toISOString();
const fail = (code, message) => { throw new TransactionEditError(code, message); };
const readRows = async (sheetsApi, name) => (await sheetsApi.readSheet(name)).rows.map((row) => row.values);

function checkCommon({ sheetsApi, operationId }) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof operationId !== 'string' || !operationId) fail('INVALID_INPUT', 'Не указано действие.');
}

const cashRow = (values, at) => ({
  Bank: CASH_BANK, AccountID: CASH_ACCOUNT_ID, Currency: CASH_CURRENCY, NormalizedDescription: normalizeDescription(values.Description),
  Status: 'Confirmed', CreatedAt: at, UpdatedAt: at, ...values,
});

/** Событие «строка создана». Поле Created не входит в историю значений, поэтому цепочку правок не меняет. */
async function createdEvent({ operationId, entityType, entityId, transactionId = '', at }) {
  return {
    ChangeID: await stableUuid(`pfa-create|${operationId}|${entityId}`), ChangeGroupID: await stableUuid(`pfa-edit-group|${operationId}`),
    EntityType: entityType, EntityID: entityId, TransactionID: transactionId, Field: 'Created', OldValue: '', NewValue: 'Created', ChangeType: 'Create', ChangedAt: at,
    ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: EDIT_REASON.CREATE,
  };
}
async function writeEvents(sheetsApi, events) {
  const known = new Set((await readRows(sheetsApi, 'ChangeLog')).map((event) => text(event.ChangeID)));
  const missing = events.filter((event) => !known.has(event.ChangeID));
  if (missing.length) await sheetsApi.appendRowsBatch('ChangeLog', missing);
}

/** Строка с этим ключом, если она уже есть. Другое содержимое под тем же ключом — конфликт. */
function existing(rows, wanted, fields) {
  const found = rows.filter((row) => text(row.TransactionID) === wanted.TransactionID);
  if (found.length > 1) fail('CONFLICT', 'Операция встречается в таблице несколько раз. Проверьте лист Transactions.');
  if (found.length && fields.some((field) => text(found[0][field]) !== text(wanted[field]))) fail('CONFLICT', 'Эта запись уже есть в таблице с другими данными. Обновите список.');
  return found[0] ?? null;
}
const MONEY = ['Bank', 'AccountID', 'Date', 'Amount', 'Currency', 'Direction'];

const guarded = (run) => async (options = {}) => withEditLock(options, async (own) => {
  try { return await run(own); } catch (error) { if (error instanceof TypeError) throw error; throw toEditError(error); }
});

/**
 * Создать счёт «Наличные»: остаток на начало и строка Accounts. Доходом остаток не считается.
 * @returns {Promise<{ changedAt, transactions, events, accounts }>}
 */
export const createCashAccount = guarded(async ({ sheetsApi, openingMinor, date, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  if (!Number.isSafeInteger(openingMinor) || openingMinor < 0 || openingMinor > AMOUNT_LIMIT) fail('INVALID_INPUT', 'Неверная сумма.');
  if (!isDay(date)) fail('INVALID_INPUT', 'Неверная дата.');
  const at = stamp(now);
  const row = cashRow({ TransactionID: OPENING_ID, Date: date, Description: 'Остаток на начало', Amount: openingMinor, Direction: 'Credit', Type: OPENING_TYPE }, at);
  const isAccount = (values) => text(values.Bank) === CASH_BANK && text(values.AccountID) === CASH_ACCOUNT_ID;
  const [rows, accounts] = [await readRows(sheetsApi, 'Transactions'), await readRows(sheetsApi, 'Accounts')];
  const old = existing(rows, row, MONEY);
  const hasAccount = accounts.some(isAccount);
  const events = [
    await createdEvent({ operationId, entityType: 'Transaction', entityId: OPENING_ID, transactionId: OPENING_ID, at }),
    await createdEvent({ operationId, entityType: 'Account', entityId: CASH_ACCOUNT_ID, at }),
  ];
  if (!old || !hasAccount) await writeEvents(sheetsApi, events);
  if (!old) await sheetsApi.appendRowsBatch('Transactions', [row]);
  if (!hasAccount) await sheetsApi.appendRowsBatch('Accounts', [{ AccountID: CASH_ACCOUNT_ID, Bank: CASH_BANK, AccountName: '', Currency: CASH_CURRENCY, IsActive: true }]);
  return { changedAt: at, transactions: [old ?? row], events, accounts: hasAccount ? accounts : await readRows(sheetsApi, 'Accounts') };
});

/** Записать трату. spendingId задан при открытии формы: повтор с ним второй траты не создаёт. */
export const addSpending = guarded(async ({ sheetsApi, spendingId, amountMinor, date, categoryId, description, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  if (typeof spendingId !== 'string' || !spendingId.startsWith(SPENDING_PREFIX) || spendingId.length < SPENDING_PREFIX.length + 8) fail('INVALID_INPUT', 'Неверный ключ траты.');
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > AMOUNT_LIMIT) fail('INVALID_INPUT', 'Неверная сумма.');
  if (!isDay(date)) fail('INVALID_INPUT', 'Неверная дата.');
  if (typeof description !== 'string' || !description.trim() || description.length > DESCRIPTION_LIMIT) fail('INVALID_INPUT', `Описание пустое или длиннее ${DESCRIPTION_LIMIT} знаков.`);
  const at = stamp(now);
  const row = cashRow({ TransactionID: spendingId, Date: date, Description: description, Amount: amountMinor, Direction: 'Debit', Type: 'Expense', CategoryID: text(categoryId) }, at);
  const rows = await readRows(sheetsApi, 'Transactions');
  if (!rows.some(isOpening)) fail('NO_CASH_ACCOUNT', 'Счёта «Наличные» ещё нет. Обновите список и создайте его.');
  const old = existing(rows, row, [...MONEY, 'Description', 'CategoryID']);
  const events = [await createdEvent({ operationId, entityType: 'Transaction', entityId: spendingId, transactionId: spendingId, at })];
  if (!old) {
    await writeEvents(sheetsApi, events);
    await sheetsApi.appendRowsBatch('Transactions', [row]);
  }
  return { changedAt: at, transactions: [old ?? row], events };
});

/** Перевести снятие на «Наличные»: создать зачисление и связать его со снятием. */
export const moveToCash = guarded(async ({ sheetsApi, transactionId, expectedUpdatedAt, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  const at = stamp(now);
  const rows = await readRows(sheetsApi, 'Transactions');
  if (!rows.some(isOpening)) fail('NO_CASH_ACCOUNT', 'Счёта «Наличные» ещё нет. Обновите список и создайте его.');
  const found = rows.filter((row) => text(row.TransactionID) === transactionId);
  if (!transactionId || found.length !== 1) fail('CONFLICT', 'Операции больше нет в таблице. Обновите список.');
  const [source] = found;
  if (isCashRow(source) || source.Direction !== 'Debit' || source.Type !== 'Transfer' || source.Currency !== CASH_CURRENCY || !Number.isSafeInteger(source.Amount) || source.Amount <= 0) {
    fail('INVALID_INPUT', 'Эту операцию нельзя перевести на «Наличные».');
  }
  const TransferID = pairTransferId(transactionId, LEG_PREFIX + transactionId);
  // Проверка до первой записи: лишняя строка не появится, если снятие уже изменили или связали.
  if (text(source.TransferID) !== TransferID && (source.UpdatedAt !== expectedUpdatedAt || text(source.TransferID))) fail('CONFLICT', 'Операцию успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
  const leg = cashRow({
    TransactionID: LEG_PREFIX + transactionId, Date: source.Date, Description: 'Снятие наличных', Amount: source.Amount, Direction: 'Credit', Type: 'Transfer', Status: 'Archived',
  }, at);
  const old = existing(rows, leg, [...MONEY, 'Type']);
  const events = [];
  if (!old) {
    events.push(await createdEvent({ operationId, entityType: 'Transaction', entityId: leg.TransactionID, transactionId: leg.TransactionID, at }));
    await writeEvents(sheetsApi, events);
    await sheetsApi.appendRowsBatch('Transactions', [leg]);
  }
  const result = await editUnlocked({
    sheetsApi, operationId, now: at, reason: EDIT_REASON.LINK,
    items: [
      { transactionId, expectedUpdatedAt, changes: { TransferID, ...(text(source.RelationshipStatus) === REVIEWED ? { RelationshipStatus: '' } : {}) } },
      { transactionId: leg.TransactionID, expectedUpdatedAt: text((old ?? leg).UpdatedAt), changes: { TransferID, Status: 'Confirmed' } },
    ],
  });
  const known = new Set(result.events.map((event) => event.ChangeID));
  return { ...result, events: [...events.filter((event) => !known.has(event.ChangeID)), ...result.events] };
});
