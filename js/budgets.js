// QUEUE-20 (W65): лимиты в листе Budgets. Одна запись — одно или несколько изменений: добавить, изменить, удалить.
// Времени изменения в этом листе нет: чужую правку ловит сравнение прежних значений. Событие пишется раньше данных,
// поэтому повтор с тем же operationId отличает свою прошлую попытку от чужой записи.
import { stableUuid } from './import-commit.js';
import { EDIT_REASON } from './change-history.js';
import { TransactionEditError, toEditError, withEditLock } from './transaction-edit.js';

export const ALL_ACCOUNTS_CURRENCY = 'KZT';
/** Потолок лимита в тиынах: 10 миллиардов. */
export const LIMIT_MAX = 1_000_000_000_000;
const text = (value) => (value == null ? '' : String(value).trim());
const readRows = async (sheetsApi, name) => (await sheetsApi.readSheet(name)).rows.map((row) => row.values);
const fail = (code, message) => { throw new TransactionEditError(code, message); };

export const isMonth = (value) => /^\d{4}-(0[1-9]|1[0-2])$/.test(text(value));
/** Строка листа -> { id, month, categoryId, accountId, limit, currency }. accountId '' — все счета. */
export const toBudget = (row) => ({
  id: text(row.BudgetID), month: text(row.Month), categoryId: text(row.CategoryID), accountId: text(row.AccountID),
  limit: row.Limit, currency: text(row.Currency).toUpperCase() || ALL_ACCOUNTS_CURRENCY,
});
const toRow = (id, budget) => ({ BudgetID: id, Month: budget.month, CategoryID: budget.categoryId, Limit: budget.limit, Currency: budget.currency, AccountID: budget.accountId });
/** На одну категорию, счёт и месяц — один лимит. */
export const budgetKey = (budget) => [budget.month, budget.categoryId, budget.accountId].join('|');
const sameBudget = (a, b) => budgetKey(a) === budgetKey(b) && a.limit === b.limit && a.currency === b.currency;
const describe = (budget) => (budget ? [budget.month, budget.categoryId, budget.accountId || 'все счета', budget.limit, budget.currency].join(' | ') : '');

function checkBudget(budget) {
  if (!isMonth(budget?.month)) fail('INVALID_INPUT', 'Не выбран месяц.');
  if (!text(budget.categoryId)) fail('INVALID_INPUT', 'Не выбрана категория.');
  if (typeof budget.accountId !== 'string') fail('INVALID_INPUT', 'Не выбран счёт.');
  if (!Number.isSafeInteger(budget.limit) || budget.limit <= 0 || budget.limit > LIMIT_MAX) fail('INVALID_INPUT', 'Неверная сумма лимита.');
  if (!/^[A-Z]{3}$/.test(budget.currency) || (!budget.accountId && budget.currency !== ALL_ACCOUNTS_CURRENCY)) fail('INVALID_INPUT', 'Неверная валюта лимита.');
}

/**
 * @param {Array<{ id?: string, expected: Object|null, next: Object|null }>} options.changes
 *   expected — что видел пользователь, null — лимита не было; next — что должно стать, null — удалить
 * @returns {Promise<{ changedAt, transactions: [], events, budgets: Object[], changes: Object[] }>}
 *   budgets — строки листа; changes — те же изменения с ключами строк, чтобы их можно было отменить
 */
export const saveBudgets = async (options = {}) => withEditLock(options, async ({ sheetsApi, changes, operationId, now = new Date() }) => {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof operationId !== 'string' || !operationId) fail('INVALID_INPUT', 'Не указано действие.');
  if (!Array.isArray(changes) || !changes.length) fail('INVALID_INPUT', 'Не указан лимит.');
  for (const { id, expected, next } of changes) {
    if (!expected && !next) fail('INVALID_INPUT', 'Не указан лимит.');
    if (expected && !text(id)) fail('INVALID_INPUT', 'Не указан лимит.');
    if (next) checkBudget(next);
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  try {
    const sheet = await readRows(sheetsApi, 'Budgets');
    const rows = sheet.map(toBudget);
    const needCategory = changes.filter(({ expected, next }) => next && next.categoryId !== expected?.categoryId);
    if (needCategory.length) {
      const known = new Set((await readRows(sheetsApi, 'Categories')).filter((row) => row.Type === 'Expense').map((row) => text(row.CategoryID)));
      if (needCategory.some(({ next }) => !known.has(next.categoryId))) fail('CONFLICT', 'Такой категории расходов в таблице нет. Обновите список.');
    }
    const log = new Set((await readRows(sheetsApi, 'ChangeLog')).map((event) => text(event.ChangeID)));
    const groupId = await stableUuid(`pfa-edit-group|${operationId}`);
    const events = [];
    const appended = [];
    const updated = [];
    const applied = [];
    const planned = new Map(rows.map((row) => [row.id, row])); // каким лист станет: ловит и повторы внутри пачки
    for (const [index, { id, expected, next }] of changes.entries()) {
      const changeId = await stableUuid(`pfa-edit|${operationId}|budget|${index}`);
      const isRetry = log.has(changeId);
      const twin = next ? [...planned.values()].find((row) => budgetKey(row) === budgetKey(next) && row.id !== text(id)) : null;
      let key = text(id);
      if (!expected) {
        const mine = key ? planned.get(key) : twin;
        if (mine && isRetry && sameBudget(mine, next)) key = mine.id;
        else if (mine || twin) fail('EXISTS', 'Такой лимит уже есть. Обновите список и измените его.');
        else {
          // Ключ зависит от месяца, категории и счёта: две вкладки не создадут один лимит дважды.
          if (!key) key = await stableUuid(`pfa-budget|${budgetKey(next)}`);
          if (planned.has(key)) key = await stableUuid(`pfa-budget|${operationId}|${index}`); // прежний лимит перенесли на другой месяц
          appended.push(toRow(key, next));
        }
      } else {
        if (rows.filter((row) => row.id === key).length > 1) fail('CONFLICT', 'Лимит встречается в листе Budgets несколько раз. Проверьте лист.');
        const row = planned.get(key);
        const isDone = next ? Boolean(row) && sameBudget(row, next) : !row;
        if (!isDone) {
          if (!row || !sameBudget(row, expected)) fail('CONFLICT', 'Лимит успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
          if (twin && budgetKey(next) !== budgetKey(expected)) fail('EXISTS', 'Такой лимит уже есть. Обновите список и измените его.');
          updated.push({ budgetId: key, expected: sheet[rows.indexOf(row)], next: next ? toRow(key, next) : null });
        }
      }
      if (next) planned.set(key, { ...next, id: key }); else planned.delete(key);
      applied.push({ id: key, expected: expected ?? null, next: next ?? null });
      events.push({
        ChangeID: changeId, ChangeGroupID: groupId, EntityType: 'Budget', EntityID: key, TransactionID: '', Field: 'Budget', OldValue: describe(expected), NewValue: describe(next),
        ChangeType: !expected ? 'Create' : next ? 'Update' : 'Delete', ChangedAt: at, ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: EDIT_REASON.MANUAL,
      });
    }
    if (appended.length || updated.length) {
      if ([...appended, ...updated.map((item) => item.next)].some((row) => row?.AccountID)) {
        try { await sheetsApi.ensureBudgetAccountColumn(); } catch (error) {
          if (error?.code === 'SCHEMA_MISMATCH') fail('CONFLICT', `${error.message} Лимит не записан.`);
          throw error;
        }
      }
      const missing = events.filter((event) => !log.has(event.ChangeID));
      if (missing.length) await sheetsApi.appendRowsBatch('ChangeLog', missing);
      if (updated.length) await sheetsApi.updateBudgetRows(updated);
      if (appended.length) await sheetsApi.appendRowsBatch('Budgets', appended);
    }
    return { changedAt: at, transactions: [], events, budgets: await readRows(sheetsApi, 'Budgets'), changes: applied };
  } catch (error) {
    throw toEditError(error);
  }
});

/** Обратные изменения: чем отменить записанное. */
export const invertChanges = (changes) => changes.map(({ id, expected, next }) => ({ id, expected: next, next: expected }));
