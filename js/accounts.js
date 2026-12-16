// QUEUE-18 (W55): название и видимость счёта в листе Accounts. Строка появляется при первой такой правке.
// Времени изменения в этом листе нет: чужую правку ловит сравнение прежних значений (updateAccountRow).
import { stableUuid } from './import-commit.js';
import { EDIT_REASON } from './change-history.js';
import { TransactionEditError, toEditError, withEditLock } from './transaction-edit.js';

export const ACCOUNT_NAME_LIMIT = 40;
const text = (value) => (value == null ? '' : String(value));
const readRows = async (sheetsApi, name) => (await sheetsApi.readSheet(name)).rows.map((row) => row.values);

/**
 * @param {{ bank, accountId, currency }} options.account
 * @param {{ name: string, active: boolean }} options.expected  что видел пользователь; счёт без строки — { name: '', active: true }
 * @param {{ name: string, active: boolean }} options.next      пустое название — вернуть обычную подпись
 * @returns {Promise<{ changedAt, transactions: [], events, accounts }>}
 */
export const saveAccount = async (options = {}) => withEditLock(options, async ({ sheetsApi, account, expected, next, operationId, now = new Date() }) => {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  const fail = (code, message) => { throw new TransactionEditError(code, message); };
  if (typeof operationId !== 'string' || !operationId || !text(account?.bank) || !text(account?.accountId) || !expected) fail('INVALID_INPUT', 'Не указан счёт.');
  if (typeof next?.name !== 'string' || typeof next?.active !== 'boolean' || next.name !== next.name.trim()) fail('INVALID_INPUT', 'Неверное название счёта.');
  if (next.name.length > ACCOUNT_NAME_LIMIT) fail('INVALID_INPUT', `Название длиннее ${ACCOUNT_NAME_LIMIT} знаков.`);
  // Кредитный лимит (16.12.2026): только если его передали; целое число тиынов ≥ 0 или null — не указан.
  const withLimit = 'creditLimit' in next;
  if (withLimit && next.creditLimit !== null && !(Number.isSafeInteger(next.creditLimit) && next.creditLimit >= 0)) fail('INVALID_INPUT', 'Неверный кредитный лимит.');
  // Входит ли счёт в общий остаток (16.12.2026): только если передали; true, false или null — по умолчанию.
  const withTotal = 'inTotal' in next;
  if (withTotal && next.inTotal !== null && typeof next.inTotal !== 'boolean') fail('INVALID_INPUT', 'Неверный признак общего остатка.');
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  try {
    const own = (await readRows(sheetsApi, 'Accounts')).filter((row) => text(row.AccountID).trim() === account.accountId && text(row.Bank).trim() === account.bank);
    if (own.length > 1) fail('CONFLICT', 'Счёт встречается в листе Accounts несколько раз. Проверьте лист.');
    const limitOf = (value) => (value === '' || value == null ? null : Number(value));
    const totalOf = (value) => (value === true || value === 'TRUE' || value === 'true' ? true : value === false || value === 'FALSE' || value === 'false' ? false : null);
    const current = own.length ? { name: text(own[0].AccountName), active: own[0].IsActive !== false, creditLimit: limitOf(own[0].CreditLimit), inTotal: totalOf(own[0].InTotal) } : { name: '', active: true, creditLimit: null, inTotal: null };
    const same = (a, b) => a.name === b.name && a.active === b.active && (!withLimit || (a.creditLimit ?? null) === (b.creditLimit ?? null))
      && (!withTotal || (a.inTotal ?? null) === (b.inTotal ?? null));
    const events = [];
    if (!same(current, next)) {
      if (!same(current, expected)) fail('CONFLICT', 'Счёт успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
      const groupId = await stableUuid(`pfa-edit-group|${operationId}`);
      const fields = [['AccountName', current.name, next.name], ['IsActive', String(current.active), String(next.active)]];
      if (withLimit) fields.push(['CreditLimit', text(current.creditLimit), text(next.creditLimit)]);
      if (withTotal) fields.push(['InTotal', text(current.inTotal), text(next.inTotal)]);
      for (const [field, before, after] of fields) {
        if (before === after) continue;
        events.push({
          ChangeID: await stableUuid(`pfa-edit|${operationId}|${account.bank}|${account.accountId}|${field}`), ChangeGroupID: groupId, EntityType: 'Account', EntityID: account.accountId, TransactionID: '',
          Field: field, OldValue: before, NewValue: after, ChangeType: 'Update', ChangedAt: at, ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: EDIT_REASON.MANUAL,
        });
      }
      const known = new Set((await readRows(sheetsApi, 'ChangeLog')).map((event) => text(event.ChangeID)));
      const missing = events.filter((event) => !known.has(event.ChangeID));
      if (missing.length) await sheetsApi.appendRowsBatch('ChangeLog', missing);
      if (withTotal && next.inTotal !== current.inTotal) await sheetsApi.ensureAccountTotalColumn();
      else if (withLimit && next.creditLimit !== current.creditLimit) await sheetsApi.ensureAccountLimitColumn();
      const extra = { ...(withLimit ? { CreditLimit: next.creditLimit } : {}), ...(withTotal ? { InTotal: next.inTotal } : {}) };
      const was = { ...(withLimit ? { CreditLimit: current.creditLimit } : {}), ...(withTotal ? { InTotal: current.inTotal } : {}) };
      if (!own.length) await sheetsApi.appendRowsBatch('Accounts', [{ AccountID: account.accountId, Bank: account.bank, AccountName: next.name, Currency: text(account.currency), IsActive: next.active, ...(withLimit ? { CreditLimit: next.creditLimit ?? '' } : {}), ...(withTotal ? { InTotal: next.inTotal ?? '' } : {}) }]);
      else await sheetsApi.updateAccountRow(account.accountId, { bank: account.bank, expected: { AccountName: current.name, IsActive: current.active, ...was }, changes: { AccountName: next.name, IsActive: next.active, ...extra } });
    }
    return { changedAt: at, transactions: [], events, accounts: await readRows(sheetsApi, 'Accounts') };
  } catch (error) {
    throw toEditError(error);
  }
});
