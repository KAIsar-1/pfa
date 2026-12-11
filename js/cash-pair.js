// Снятие наличных = перевод на собственный счёт Cash: две связанные записи (ТЗ ред. 1.2).
//  - proposeCashPair  — только предлагает пару; ничего не создаёт и не пишет;
//  - confirmCashPair  — создаёт пару, и только после явного подтверждения пользователя.
// Пока пара не подтверждена, снятие остаётся обычным неподтверждённым Transfer и
// в доходы/расходы не входит (js/calculations.js). Суммы — целые тиыны.
import { DIRECTION, TYPE } from './types.js';
import { computeFingerprint, normalizeDescription } from './normalizer.js';

export const CASH_BANK = 'Cash';
export const DEFAULT_CASH_ACCOUNT_ID = 'cash';
const CASH_DESCRIPTION = 'Снятие наличных';

/** Ключ пары: одна и та же операция снятия всегда даёт один и тот же transferId. */
export const cashTransferId = (withdrawalId) => `cash-${withdrawalId}`;

/**
 * Предложить пару для снятия наличных.
 * Подходит только активный Debit-Transfer без TransferID. Ничего не мутирует.
 *
 * @param {Object} withdrawal  подтверждённая операция из Transactions
 * @param {Object} [options]   existing — уже подтверждённые операции; cashAccountId
 * @returns {{eligible:false, reason:string} | {eligible:true, proposal:Object}}
 */
export function proposeCashPair(withdrawal, { existing = [], cashAccountId = DEFAULT_CASH_ACCOUNT_ID } = {}) {
  if (!withdrawal || withdrawal.status === 'Archived') return { eligible: false, reason: 'Archived' };
  if (withdrawal.type !== TYPE.TRANSFER || withdrawal.direction !== DIRECTION.DEBIT) {
    return { eligible: false, reason: 'NotDebitTransfer' };
  }
  if (withdrawal.transferId) return { eligible: false, reason: 'AlreadyLinked' };
  if (withdrawal.accountId === cashAccountId) return { eligible: false, reason: 'AlreadyCashAccount' };
  if (!Number.isInteger(withdrawal.amountMinor) || withdrawal.amountMinor <= 0) {
    return { eligible: false, reason: 'InvalidAmount' };
  }
  const transferId = cashTransferId(withdrawal.transactionId);
  if (existing.some((tx) => tx.transferId === transferId)) return { eligible: false, reason: 'AlreadyConfirmed' };

  return {
    eligible: true,
    proposal: {
      status: 'Proposed',
      transferId,
      withdrawalTransactionId: withdrawal.transactionId,
      cashAccountId,
      amountMinor: withdrawal.amountMinor,
      currency: withdrawal.currency,
      date: withdrawal.date,
      time: withdrawal.time ?? null,
    },
  };
}

/**
 * Создать пару после подтверждения пользователя.
 * Без confirmedByUser === true бросает ошибку и ничего не создаёт.
 * Идемпотентна: повторный вызов для того же снятия возвращает created:false.
 *
 * @returns {Promise<{created:boolean, reason?:string, withdrawal?:Object, cashTransaction?:Object, transfer?:Object}>}
 */
export async function confirmCashPair(withdrawal, proposal, {
  confirmedByUser = false,
  existing = [],
  now = new Date(),
  idFactory = () => globalThis.crypto.randomUUID(),
} = {}) {
  if (confirmedByUser !== true) {
    throw new Error('Пара для снятия наличных создаётся только после подтверждения пользователя.');
  }
  const check = proposeCashPair(withdrawal, { existing, cashAccountId: proposal?.cashAccountId });
  if (!check.eligible) return { created: false, reason: check.reason };
  const fresh = check.proposal;
  // Предложение должно соответствовать текущему состоянию операции, а не устаревшему
  if (!proposal || proposal.transferId !== fresh.transferId || proposal.amountMinor !== fresh.amountMinor
    || proposal.currency !== fresh.currency || proposal.date !== fresh.date) {
    return { created: false, reason: 'StaleProposal' };
  }

  const stamp = now.toISOString();
  const normalizedDescription = normalizeDescription(CASH_DESCRIPTION);
  const cashLeg = {
    bank: CASH_BANK,
    accountId: fresh.cashAccountId,
    date: fresh.date,
    time: fresh.time,
    amountMinor: fresh.amountMinor,
    currency: fresh.currency,
    direction: DIRECTION.CREDIT,
    type: TYPE.TRANSFER,
    description: CASH_DESCRIPTION,
    normalizedDescription,
    sourceTransactionId: null,
  };
  const fingerprint = await computeFingerprint(cashLeg);
  const cashTransaction = {
    transactionId: idFactory(),
    ...cashLeg,
    merchant: null,
    categoryId: null,
    subcategoryId: null,
    transferId: fresh.transferId,
    relatedTransactionId: withdrawal.transactionId,
    fingerprint,
    importId: null,
    comment: '',
    status: 'Confirmed',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const linkedWithdrawal = {
    ...withdrawal,
    transferId: fresh.transferId,
    relatedTransactionId: cashTransaction.transactionId,
    updatedAt: stamp,
  };
  const transfer = {
    transferId: fresh.transferId,
    fromTransactionId: withdrawal.transactionId,
    toTransactionId: cashTransaction.transactionId,
    amountMinor: fresh.amountMinor,
    currency: fresh.currency,
    status: 'Confirmed',
    confirmedAt: stamp,
  };
  return { created: true, withdrawal: linkedWithdrawal, cashTransaction, transfer };
}
