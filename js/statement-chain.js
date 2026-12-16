// Сверка цепочкой (решение владельца 16.12.2026): в выписках Forte и Home Credit нет остатка на начало
// и итогов, есть только остаток на конец. Остаток на начало берётся из прошлой выписки того же счёта,
// которая закончилась днём раньше. Тогда остаток прошлой + поступления − списания = остаток этой.
// У кредитки остаток — доступная сумма: лимит в разности сокращается, пока он не менялся.

const DONE = new Set(['Completed', 'CompletedWithWarnings']);
const text = (value) => (value == null ? '' : String(value).trim());
const dayBefore = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
const dayAfter = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
const fromMinor = (minor) => `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/**
 * Нужна ли выписке цепочка: остатка на начало и итогов нет, остаток на конец есть.
 * Выписки с итогами по типам (Freedom) сверяются по ним и цепочку не используют.
 */
export const needsChain = (expected) =>
  Boolean(expected) && expected.summaryMissing === true && expected.openingBalance == null && expected.closingBalance != null;

/**
 * @param {object} expected  expected адаптера
 * @param {{ bank: string, accountId: string, imports: object[]|null }} context  imports — строки ImportLog; null — не прочитаны
 * @returns {object} новый expected: остаток на начало из прошлой выписки или chain: { status, ... } для проверки
 */
export function chainExpected(expected, { bank, accountId, imports }) {
  if (!needsChain(expected)) return expected;
  if (!Array.isArray(imports)) return { ...expected, summaryMissing: false, reconciliationComplete: undefined, chain: { status: 'unknown' } };
  const { periodStart: start, periodEnd: end } = expected;
  const own = imports.filter((row) => text(row.Bank) === bank && text(row.AccountID) === accountId && DONE.has(text(row.ImportStatus))
    && text(row.PeriodStart) && text(row.PeriodEnd));
  const base = { ...expected, summaryMissing: false, reconciliationComplete: undefined };
  // Та же выписка уже записана (тот же период): повтор, его ловит запись по FileHash и проверка дубликатов.
  const others = own.filter((row) => !(text(row.PeriodStart) === start && text(row.PeriodEnd) === end));
  const overlap = others.find((row) => text(row.PeriodStart) <= end && text(row.PeriodEnd) >= start);
  if (overlap) return { ...base, chain: { status: 'overlap', from: text(overlap.PeriodStart), to: text(overlap.PeriodEnd) } };
  const earlier = others
    .filter((row) => text(row.PeriodEnd) < start && text(row.StatementBalance) !== '' && Number.isFinite(Number(row.StatementBalance)))
    .sort((a, b) => text(b.PeriodEnd).localeCompare(text(a.PeriodEnd)))[0];
  if (!earlier) return { ...base, chain: { status: 'first' } };
  if (text(earlier.PeriodEnd) !== dayBefore(start)) {
    return { ...base, chain: { status: 'gap', from: dayAfter(text(earlier.PeriodEnd)), to: dayBefore(start) } };
  }
  return { ...base, openingBalance: fromMinor(Number(earlier.StatementBalance)), chain: { status: 'linked', previousEnd: text(earlier.PeriodEnd) } };
}
