// Депозиты без выписок (решение владельца 16.12.2026): счёт ведётся вручную, как «Наличные». Чистые функции.
//
// Счёт: Bank — банк, который назвал пользователь; AccountID — «deposit-» и 8 шестнадцатеричных знаков. Строки без
// номера импорта, вид строки виден по ключу:
//   <счёт>-opening       — остаток на начало (один на счёт): не доход, с его даты считается остаток;
//   <счёт>-in-<операция> — пополнение депозита с карты: живёт, только пока связано со списанием с карты;
//   <счёт>-out-<операция>— снятие с депозита на карту: живёт, только пока связано с зачислением на карту;
//   <счёт>-int-<uuid>    — проценты, внесённые вручную (доход);
//   <счёт>-adj-<uuid>    — уменьшение остатка, внесённое вручную (перевод без второй стороны, не расход).

export const DEPOSIT_PREFIX = 'deposit-';
export const DEPOSIT_CURRENCY = 'KZT';
export const INTEREST_TEXT = 'Проценты по депозиту';
export const ADJUST_TEXT = 'Корректировка остатка депозита';

const text = (value) => (value == null ? '' : String(value));
const id = (values) => text(values?.TransactionID);

export const isDepositId = (accountId) => /^deposit-[0-9a-f]{8}$/.test(text(accountId));
export const depositKey = (bank, accountId) => `${text(bank)}|${text(accountId)}`;
export const openingId = (accountId) => `${accountId}-opening`;
export const inLegId = (accountId, transactionId) => `${accountId}-in-${transactionId}`;
export const outLegId = (accountId, transactionId) => `${accountId}-out-${transactionId}`;

export const isDepositRow = (values) => text(values?.ImportID) === '' && isDepositId(values?.AccountID);
export const isDepositOpening = (values) => isDepositRow(values) && id(values) === openingId(text(values.AccountID));
export const isDepositLeg = (values) => isDepositRow(values) && [`${values.AccountID}-in-`, `${values.AccountID}-out-`].some((head) => id(values).startsWith(head));
/** Строка внесена пользователем: сумму, дату и описание можно менять. */
export const isDepositManual = (values) => isDepositRow(values) && (isDepositOpening(values)
  || ([`${values.AccountID}-int-`, `${values.AccountID}-adj-`].some((head) => id(values).startsWith(head)) && text(values.TransferID).trim() === ''));

/** Подходит ли сторона-депозит к своей операции на карте: ключ строки выписан из ключа этой операции. */
export function legMatches(debit, credit) {
  if (isDepositLeg(credit)) return id(credit) === inLegId(text(credit.AccountID), id(debit));
  if (isDepositLeg(debit)) return id(debit) === outLegId(text(debit.AccountID), id(credit));
  return true;
}

/**
 * Остаток депозита: остаток на начало плюс пополнения и проценты, минус снятия — с даты остатка на начало.
 * @returns {{ exists: boolean, minor: number, opening: Object|null }}
 */
export function depositBalance(rows, bank, accountId) {
  const own = rows.filter((values) => isDepositRow(values) && text(values.Bank) === text(bank) && text(values.AccountID) === text(accountId));
  const opening = own.find(isDepositOpening) ?? null;
  const since = text(opening?.Date);
  let minor = 0;
  for (const values of own) {
    if (values.Status !== 'Confirmed' || values.Currency !== DEPOSIT_CURRENCY || !Number.isSafeInteger(values.Amount) || text(values.Date) < since) continue;
    minor += values.Direction === 'Debit' ? -values.Amount : values.Amount;
  }
  return { exists: opening !== null, minor, opening };
}

/** Депозиты, у которых есть остаток на начало: [{ bank, accountId, key }]. */
export function depositsOf(rows) {
  const seen = new Map();
  for (const values of rows) if (isDepositOpening(values)) seen.set(depositKey(values.Bank, values.AccountID), { bank: text(values.Bank), accountId: text(values.AccountID), key: depositKey(values.Bank, values.AccountID) });
  return [...seen.values()];
}

/** Слова в описании перевода, похожие на депозит. Решает всё равно пользователь. */
export const looksLikeDeposit = (description) => /(депозит|deposit|вклад|сбереж|сберег|накопит|копилк|savings)/iu.test(text(description));
