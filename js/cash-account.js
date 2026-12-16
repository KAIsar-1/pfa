// QUEUE-18 (W54–W58): счёт «Наличные» — ключи, виды строк и остаток. Чистые функции, без сети и зависимостей.
//
// У строк «Наличных» нет номера импорта. Вид строки виден по ключу, он задаётся один раз:
//   cash-opening        — остаток на начало (один на счёт): не доход и не перевод, с его даты считается остаток;
//   cash-out-<uuid>     — трата, внесённая вручную; ключ создаётся при открытии формы;
//   cash-in-<снятие>    — зачисление от снятия в банкомате: живёт, только пока связано со своим снятием.

import { isDepositLeg, isDepositManual, isDepositOpening, isDepositRow } from './deposit-account.js';

export const CASH_BANK = 'Наличные';
export const CASH_ACCOUNT_ID = 'cash';
export const CASH_KEY = `${CASH_BANK}|${CASH_ACCOUNT_ID}`;
export const CASH_CURRENCY = 'KZT';
export const OPENING_ID = 'cash-opening';
export const OPENING_TYPE = 'OpeningBalance';
export const SPENDING_PREFIX = 'cash-out-';
export const LEG_PREFIX = 'cash-in-';
export const DEFAULT_SPENDING = 'Трата наличными';
export const DESCRIPTION_LIMIT = 200;
/** Больше десяти миллиардов тенге в кошельке не бывает: это опечатка. */
export const AMOUNT_LIMIT = 1_000_000_000_000;

const text = (value) => (value == null ? '' : String(value));
const id = (values) => text(values?.TransactionID);

export const isCashRow = (values) => text(values?.Bank) === CASH_BANK && text(values?.AccountID) === CASH_ACCOUNT_ID && text(values?.ImportID) === '';
export const isOpening = (values) => isCashRow(values) && id(values) === OPENING_ID;
export const isCashLeg = (values) => isCashRow(values) && id(values).startsWith(LEG_PREFIX);
export const isSpending = (values) => isCashRow(values) && id(values).startsWith(SPENDING_PREFIX);
/** Строка внесена пользователем: у неё можно менять сумму, дату и описание. Депозиты (js/deposit-account.js) — тоже. */
export const isManualRow = (values) => isOpening(values) || (isSpending(values) && text(values.TransferID).trim() === '') || isDepositManual(values);
/** Остаток на начало «Наличных» или депозита: не доход и не исключается. */
export const isAnyOpening = (values) => isOpening(values) || isDepositOpening(values);
/** Вторая сторона, созданная приложением (снятие на «Наличные», перевод на депозит или с него): учитывается только вместе со связью. */
export const isLegRow = (values) => isCashLeg(values) || isDepositLeg(values);
/** Строка счёта, который ведётся вручную: «Наличные» или депозит. */
export const isManualAccountRow = (values) => isCashRow(values) || isDepositRow(values);

/** Настоящий календарный день YYYY-MM-DD. */
export function isDay(value) {
  if (!/^(19|20)\d{2}-\d{2}-\d{2}$/.test(text(value))) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** «2 500,50» -> 250050 тиын; не сумма — null. */
export function parseMoney(value) {
  const match = /^(\d{1,10})(?:[.,](\d{1,2}))?$/.exec(text(value).replace(/\s/g, ''));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

/** Похоже ли списание с карты на снятие в банкомате. Решает всё равно пользователь. */
export const isWithdrawal = (values) => values?.Direction === 'Debit' && values.Type === 'Transfer' && text(values.TransferID).trim() === ''
  && values.Currency === CASH_CURRENCY && !isCashRow(values) && /^(банкомат|снятие|atm)(?![\p{L}\p{N}])/iu.test(text(values.Description).trim());

/**
 * Остаток наличных: остаток на начало плюс зачисления и минус траты с его даты. Более ранние операции деньги
 * в кошельке не меняют: они уже учтены в сумме, которую назвал пользователь.
 * @param {Object[]} rows  значения строк Transactions
 * @returns {{ exists: boolean, minor: number, opening: Object|null }}
 */
export function cashBalance(rows) {
  const opening = rows.find(isOpening) ?? null;
  const since = text(opening?.Date);
  let minor = 0;
  for (const values of rows) {
    if (!isCashRow(values) || values.Status !== 'Confirmed' || values.Currency !== CASH_CURRENCY || !Number.isSafeInteger(values.Amount) || text(values.Date) < since) continue;
    minor += values.Direction === 'Debit' ? -values.Amount : values.Amount;
  }
  return { exists: opening !== null, minor, opening };
}
