import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeCashPair, confirmCashPair, cashTransferId } from '../js/cash-pair.js';
import { summarize } from '../js/calculations.js';

const withdrawal = (over = {}) => ({
  transactionId: 'w1', bank: 'Kaspi', accountId: 'KZ-1', date: '2026-11-10', time: null,
  amountMinor: 2000000, currency: 'KZT', direction: 'Debit', type: 'Transfer',
  description: 'Снятие', transferId: null, relatedTransactionId: null, status: 'Confirmed', ...over,
});
const ids = () => { let n = 0; return () => `id-${++n}`; };

test('предложение создаётся для обычного Debit-Transfer и ничего не меняет', () => {
  const w = withdrawal();
  const before = JSON.stringify(w);
  const r = proposeCashPair(w);
  assert.equal(r.eligible, true);
  assert.equal(r.proposal.status, 'Proposed');
  assert.equal(r.proposal.transferId, cashTransferId('w1'));
  assert.equal(r.proposal.amountMinor, 2000000);
  assert.equal(r.proposal.cashAccountId, 'cash');
  assert.equal(JSON.stringify(w), before);
});

test('предложение не создаётся для неподходящих операций', () => {
  assert.equal(proposeCashPair(withdrawal({ direction: 'Credit' })).reason, 'NotDebitTransfer');
  assert.equal(proposeCashPair(withdrawal({ type: 'Expense' })).reason, 'NotDebitTransfer');
  assert.equal(proposeCashPair(withdrawal({ transferId: 'tr9' })).reason, 'AlreadyLinked');
  assert.equal(proposeCashPair(withdrawal({ status: 'Archived' })).reason, 'Archived');
  assert.equal(proposeCashPair(withdrawal({ accountId: 'cash' })).reason, 'AlreadyCashAccount');
  assert.equal(proposeCashPair(withdrawal({ amountMinor: 10.5 })).reason, 'InvalidAmount');
});

test('без подтверждения пользователя пара не создаётся', async () => {
  const w = withdrawal();
  const { proposal } = proposeCashPair(w);
  await assert.rejects(() => confirmCashPair(w, proposal), /подтверждения пользователя/);
  await assert.rejects(() => confirmCashPair(w, proposal, { confirmedByUser: 'yes' }), /подтверждения пользователя/);
});

test('подтверждённая пара: две связанные записи и запись для Transfers', async () => {
  const w = withdrawal();
  const { proposal } = proposeCashPair(w);
  const r = await confirmCashPair(w, proposal, { confirmedByUser: true, idFactory: ids(), now: new Date('2026-12-02T00:00:00Z') });
  assert.equal(r.created, true);
  assert.equal(r.cashTransaction.direction, 'Credit');
  assert.equal(r.cashTransaction.type, 'Transfer');
  assert.equal(r.cashTransaction.accountId, 'cash');
  assert.equal(r.cashTransaction.amountMinor, 2000000);
  assert.equal(r.cashTransaction.status, 'Confirmed');
  assert.equal(r.cashTransaction.sourceTransactionId, null);
  assert.match(r.cashTransaction.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(r.withdrawal.transferId, r.cashTransaction.transferId);
  assert.equal(r.withdrawal.relatedTransactionId, r.cashTransaction.transactionId);
  assert.deepEqual(r.transfer, {
    transferId: 'cash-w1', fromTransactionId: 'w1', toTransactionId: 'id-1',
    amountMinor: 2000000, currency: 'KZT', status: 'Confirmed', confirmedAt: '2026-12-02T00:00:00.000Z',
  });
  assert.equal(w.transferId, null); // исходный объект не мутирован
});

test('повторное подтверждение идемпотентно: второй пары нет', async () => {
  const w = withdrawal();
  const { proposal } = proposeCashPair(w);
  const first = await confirmCashPair(w, proposal, { confirmedByUser: true, idFactory: ids() });
  const existing = [first.withdrawal, first.cashTransaction];
  const again = await confirmCashPair(first.withdrawal, proposal, { confirmedByUser: true, existing, idFactory: ids() });
  assert.equal(again.created, false);
  assert.equal(again.reason, 'AlreadyLinked');
  // и по исходной (устаревшей) копии операции, если пара уже есть в реестре
  const stale = await confirmCashPair(w, proposal, { confirmedByUser: true, existing, idFactory: ids() });
  assert.equal(stale.created, false);
  assert.equal(stale.reason, 'AlreadyConfirmed');
});

test('устаревшее предложение (сумма изменилась) не применяется', async () => {
  const w = withdrawal();
  const { proposal } = proposeCashPair(w);
  const r = await confirmCashPair(withdrawal({ amountMinor: 1_700_000 }), proposal, { confirmedByUser: true });
  assert.equal(r.created, false);
  assert.equal(r.reason, 'StaleProposal');
});

test('аналитика: до подтверждения снятие — неподтверждённый Transfer, после — подтверждённый; доходы и расходы не меняются', async () => {
  const w = withdrawal();
  const before = summarize([w]).KZT;
  assert.equal(before.unconfirmedTransfers, 2000000);
  assert.equal(before.confirmedTransfers, 0);

  const { proposal } = proposeCashPair(w);
  const r = await confirmCashPair(w, proposal, { confirmedByUser: true, idFactory: ids() });
  const after = summarize([r.withdrawal, r.cashTransaction]).KZT;
  assert.equal(after.unconfirmedTransfers, 0);
  assert.equal(after.confirmedTransfers, 2000000); // две ноги пары, один TransferID: сумма один раз
  assert.equal(after.income, 0);
  assert.equal(after.expense, 0);
  assert.equal(after.financialResult, 0);
});
