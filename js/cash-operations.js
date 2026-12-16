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
import {
  ADJUST_TEXT, DEPOSIT_CURRENCY, INTEREST_TEXT, inLegId, isDepositId, isDepositOpening, isDepositRow, openingId, outLegId,
} from './deposit-account.js';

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

// ---- депозиты без выписок (16.12.2026): то же, что у «Наличных», но счетов может быть несколько ----

const BANK_LIMIT = 40;
const NAME_LIMIT = 60;
const depositRow = (account, values, at) => ({
  Bank: account.bank, AccountID: account.accountId, Currency: DEPOSIT_CURRENCY, NormalizedDescription: normalizeDescription(values.Description),
  Status: 'Confirmed', CreatedAt: at, UpdatedAt: at, ...values,
});
function checkDeposit(account) {
  if (!account || !isDepositId(account.accountId)) fail('INVALID_INPUT', 'Неверный счёт депозита.');
  if (typeof account.bank !== 'string' || !account.bank.trim() || account.bank.length > BANK_LIMIT) fail('INVALID_INPUT', 'Укажите банк депозита.');
}
const hasOpening = (rows, account) => rows.some((values) => isDepositOpening(values) && text(values.Bank) === account.bank && text(values.AccountID) === account.accountId);

/** Создать депозит: остаток на начало и строка Accounts с названием. Доходом остаток не считается. */
export const createDepositAccount = guarded(async ({ sheetsApi, account, name, openingMinor, date, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  checkDeposit(account);
  if (typeof name !== 'string' || !name.trim() || name.length > NAME_LIMIT) fail('INVALID_INPUT', 'Укажите название депозита.');
  if (!Number.isSafeInteger(openingMinor) || openingMinor < 0 || openingMinor > AMOUNT_LIMIT) fail('INVALID_INPUT', 'Неверная сумма.');
  if (!isDay(date)) fail('INVALID_INPUT', 'Неверная дата.');
  const at = stamp(now);
  const id = openingId(account.accountId);
  const row = depositRow(account, { TransactionID: id, Date: date, Description: 'Остаток на начало', Amount: openingMinor, Direction: 'Credit', Type: OPENING_TYPE }, at);
  const isAccount = (values) => text(values.Bank) === account.bank && text(values.AccountID) === account.accountId;
  const [rows, accounts] = [await readRows(sheetsApi, 'Transactions'), await readRows(sheetsApi, 'Accounts')];
  const old = existing(rows, row, MONEY);
  const hasAccount = accounts.some(isAccount);
  const events = [
    await createdEvent({ operationId, entityType: 'Transaction', entityId: id, transactionId: id, at }),
    await createdEvent({ operationId, entityType: 'Account', entityId: account.accountId, at }),
  ];
  if (!old || !hasAccount) await writeEvents(sheetsApi, events);
  if (!old) await sheetsApi.appendRowsBatch('Transactions', [row]);
  if (!hasAccount) await sheetsApi.appendRowsBatch('Accounts', [{ AccountID: account.accountId, Bank: account.bank, AccountName: name.trim(), Currency: DEPOSIT_CURRENCY, IsActive: true }]);
  return { changedAt: at, transactions: [old ?? row], events, accounts: hasAccount ? accounts : await readRows(sheetsApi, 'Accounts') };
});

/**
 * Проценты (kind 'interest', доход) или уменьшение остатка (kind 'adjust', перевод без второй стороны).
 * entryId задан при открытии формы: повтор с ним второй строки не создаёт.
 */
export const addDepositEntry = guarded(async ({ sheetsApi, account, entryId, kind, amountMinor, date, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  checkDeposit(account);
  const head = `${account.accountId}-${kind === 'interest' ? 'int' : kind === 'adjust' ? 'adj' : ''}-`;
  if (!['interest', 'adjust'].includes(kind) || typeof entryId !== 'string' || !entryId.startsWith(head) || entryId.length < head.length + 8) fail('INVALID_INPUT', 'Неверный ключ записи.');
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > AMOUNT_LIMIT) fail('INVALID_INPUT', 'Неверная сумма.');
  if (!isDay(date)) fail('INVALID_INPUT', 'Неверная дата.');
  const at = stamp(now);
  const interest = kind === 'interest';
  const row = depositRow(account, {
    TransactionID: entryId, Date: date, Description: interest ? INTEREST_TEXT : ADJUST_TEXT, Amount: amountMinor,
    Direction: interest ? 'Credit' : 'Debit', Type: interest ? 'Income' : 'Transfer', ...(interest ? {} : { RelationshipStatus: REVIEWED }),
  }, at);
  const rows = await readRows(sheetsApi, 'Transactions');
  if (!hasOpening(rows, account)) fail('NO_CASH_ACCOUNT', 'Этого депозита нет в таблице. Обновите список.');
  const old = existing(rows, row, MONEY);
  const events = [await createdEvent({ operationId, entityType: 'Transaction', entityId: entryId, transactionId: entryId, at })];
  if (!old) {
    await writeEvents(sheetsApi, events);
    await sheetsApi.appendRowsBatch('Transactions', [row]);
  }
  return { changedAt: at, transactions: [old ?? row], events };
});

/**
 * Перевод между картой и депозитом: создать сторону депозита и связать её с операцией на карте.
 * Списание с карты — пополнение депозита; зачисление на карту — снятие с депозита.
 */
export const moveToDeposit = guarded(async ({ sheetsApi, account, transactionId, expectedUpdatedAt, operationId, now = new Date() } = {}) => {
  checkCommon({ sheetsApi, operationId });
  checkDeposit(account);
  const at = stamp(now);
  const rows = await readRows(sheetsApi, 'Transactions');
  if (!hasOpening(rows, account)) fail('NO_CASH_ACCOUNT', 'Этого депозита нет в таблице. Обновите список.');
  const found = rows.filter((row) => text(row.TransactionID) === transactionId);
  if (!transactionId || found.length !== 1) fail('CONFLICT', 'Операции больше нет в таблице. Обновите список.');
  const [source] = found;
  if (isCashRow(source) || isDepositRow(source) || source.Type !== 'Transfer' || source.Currency !== DEPOSIT_CURRENCY || !Number.isSafeInteger(source.Amount) || source.Amount <= 0
    || !['Debit', 'Credit'].includes(source.Direction)) {
    fail('INVALID_INPUT', 'Эту операцию нельзя связать с депозитом.');
  }
  const toDeposit = source.Direction === 'Debit';
  const legId = toDeposit ? inLegId(account.accountId, transactionId) : outLegId(account.accountId, transactionId);
  const TransferID = toDeposit ? pairTransferId(transactionId, legId) : pairTransferId(legId, transactionId);
  if (text(source.TransferID) !== TransferID && (source.UpdatedAt !== expectedUpdatedAt || text(source.TransferID))) fail('CONFLICT', 'Операцию успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
  const leg = depositRow(account, {
    TransactionID: legId, Date: source.Date, Description: toDeposit ? 'Пополнение депозита' : 'Снятие с депозита', Amount: source.Amount,
    Direction: toDeposit ? 'Credit' : 'Debit', Type: 'Transfer', Status: 'Archived',
  }, at);
  const old = existing(rows, leg, [...MONEY, 'Type']);
  const events = [];
  if (!old) {
    events.push(await createdEvent({ operationId, entityType: 'Transaction', entityId: legId, transactionId: legId, at }));
    await writeEvents(sheetsApi, events);
    await sheetsApi.appendRowsBatch('Transactions', [leg]);
  }
  const result = await editUnlocked({
    sheetsApi, operationId, now: at, reason: EDIT_REASON.LINK,
    items: [
      { transactionId, expectedUpdatedAt, changes: { TransferID, ...(text(source.RelationshipStatus) === REVIEWED ? { RelationshipStatus: '' } : {}) } },
      { transactionId: legId, expectedUpdatedAt: text((old ?? leg).UpdatedAt), changes: { TransferID, Status: 'Confirmed' } },
    ],
  });
  const known = new Set(result.events.map((event) => event.ChangeID));
  return { ...result, events: [...events.filter((event) => !known.has(event.ChangeID)), ...result.events] };
});
