import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { findTransferCandidates, confirmTransferPair } from '../js/transfer-detection.js';

const base = (overrides = {}) => ({
  TransactionID: 'TX-A', Date: '2026-12-01', Amount: 12500, Currency: 'KZT',
  Direction: 'Debit', AccountID: 'ACC-A', Type: 'Transfer', Status: 'Confirmed',
  TransferID: '', Description: 'Перевод собственных средств', ...overrides,
});
const pair = () => [base(), base({ TransactionID: 'TX-B', Direction: 'Credit', AccountID: 'ACC-B', Description: 'Пополнение собственных средств' })];
function sequenceUuid() {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

test('confirmTransferPair rejects blank confirmedBy', () => {
  const result = confirmTransferPair({ debitTransactionId: 'TX-A', creditTransactionId: 'TX-B', transactions: pair(), confirmedBy: '  ', confirmedAt: '2026-12-03T10:00:00Z' });
  assert.equal(result.ok, false); assert.equal(result.code, 'CONFIRMED_BY_REQUIRED');
});
test('confirmTransferPair rejects impossible and non-ISO confirmedAt values', () => {
  for (const confirmedAt of ['not-a-date', '2026-02-30T10:00:00Z', '2026-12-03', '2026-12-03T10:00:00+05:00']) {
    const result = confirmTransferPair({ debitTransactionId: 'TX-A', creditTransactionId: 'TX-B', transactions: pair(), confirmedBy: 'user-1', confirmedAt });
    assert.equal(result.ok, false, confirmedAt); assert.equal(result.code, 'INVALID_CONFIRMED_AT', confirmedAt);
  }
});
test('confirmTransferPair emits three complete 15-column ChangeLog events with unique IDs and shared group', () => {
  const result = confirmTransferPair({ debitTransactionId: 'TX-A', creditTransactionId: 'TX-B', transactions: pair(), confirmedBy: ' user-1 ', confirmedAt: '2026-12-03T10:00:00Z', idFactory: sequenceUuid() });
  assert.equal(result.ok, true);
  assert.equal(result.transfer.CreatedAt, '2026-12-03T10:00:00Z');
  assert.equal(result.transfer.UpdatedAt, '2026-12-03T10:00:00Z');
  assert.equal(result.changeLogEvents.length, 3);
  const expected = ['ChangeID','ChangeGroupID','EntityType','EntityID','TransactionID','Field','OldValue','NewValue','ChangeType','ChangedAt','ChangedBy','Source','RelatedEntityType','RelatedEntityID','Reason'];
  for (const event of result.changeLogEvents) assert.deepEqual(Object.keys(event), expected);
  assert.equal(new Set(result.changeLogEvents.map((e) => e.ChangeID)).size, 3);
  assert.equal(new Set(result.changeLogEvents.map((e) => e.ChangeGroupID)).size, 1);
  assert.ok(result.changeLogEvents.every((e) => e.ChangedBy === 'user-1' && e.Source === 'UI / UserAction'));
  assert.deepEqual(result.changeLogEvents.map((e) => e.Field), ['Status','TransferID','TransferID']);
});
test('NO_CANDIDATES requires user confirmation and does not mutate the transaction', () => {
  const tx = base({ Description: '' }); const snapshot = structuredClone(tx);
  const result = findTransferCandidates({ targetTransactionId: 'TX-A', transactions: [tx] });
  assert.equal(result.status, 'NO_CANDIDATES'); assert.equal(result.requiresUserConfirmation, true); assert.deepEqual(result.candidates, []); assert.deepEqual(tx, snapshot);
});
test('description mismatch uses DESCRIPTION_NO_MATCH, including empty descriptions', () => {
  const [a,b] = pair(); a.Description = ''; b.Description = '';
  const result = findTransferCandidates({ targetTransactionId: 'TX-A', transactions: [a,b] });
  assert.ok(result.candidates[0].reasons.includes('DESCRIPTION_NO_MATCH'));
  assert.ok(!result.candidates[0].reasons.includes('DESCRIPTION_NONE'));
});
test('equal rank candidates sort by dateDiffDays, candidate Date, then TransactionID', () => {
  const target = base({ Date: '2026-12-05' });
  const candidates = [
    base({ TransactionID: 'TX-0', Date: '2026-12-06', Direction: 'Credit', AccountID: 'ACC-Z', Description: 'unrelated Z' }),
    base({ TransactionID: 'TX-Z', Date: '2026-12-04', Direction: 'Credit', AccountID: 'ACC-B', Description: 'unrelated B' }),
    base({ TransactionID: 'TX-A2', Date: '2026-12-04', Direction: 'Credit', AccountID: 'ACC-C', Description: 'unrelated C' }),
    base({ TransactionID: 'TX-C', Date: '2026-12-08', Direction: 'Credit', AccountID: 'ACC-D', Description: 'unrelated D' }),
  ];
  const result = findTransferCandidates({ targetTransactionId: 'TX-A', transactions: [target, ...candidates] });
  assert.deepEqual(result.candidates.map((c) => c.transactionId), ['TX-A2','TX-Z','TX-0','TX-C']);
  assert.deepEqual(result.candidates.map((c) => c.rank), [4,4,4,4]);
  assert.deepEqual(result.candidates.map((c) => c.dateDiffDays), [1,1,1,3]);
});
test('NeedsReview transfer blocks the pair; Cancelled does not', () => {
  const txs = pair();
  const active = findTransferCandidates({ targetTransactionId: 'TX-A', transactions: txs, transfers: [{ TransferID: 'TR-1', FromTransactionID: 'TX-A', ToTransactionID: 'TX-B', Status: 'NeedsReview' }] });
  const cancelled = findTransferCandidates({ targetTransactionId: 'TX-A', transactions: txs, transfers: [{ TransferID: 'TR-1', FromTransactionID: 'TX-A', ToTransactionID: 'TX-B', Status: 'Cancelled' }] });
  assert.equal(active.status, 'ALREADY_LINKED');
  assert.equal(cancelled.status, 'CANDIDATES_FOUND');
});

test('confirmTransferPair refuses duplicate generated UUIDs for ChangeLog records',()=>{
  const fixed='00000000-0000-4000-8000-000000000001';
  const result=confirmTransferPair({debitTransactionId:'TX-A',creditTransactionId:'TX-B',transactions:pair(),confirmedBy:'user-1',confirmedAt:'2026-12-03T10:00:00Z',idFactory:()=>fixed});
  assert.equal(result.ok,false); assert.equal(result.code,'ID_GENERATION_FAILED');
});

test('invalid target amount or date is TARGET_NOT_ELIGIBLE', () => {
  for (const overrides of [{Amount:0}, {Amount:1.5}, {Date:'2026-02-30'}]) {
    const target = base(overrides);
    const result = findTransferCandidates({targetTransactionId:'TX-A', transactions:[target]});
    assert.equal(result.status, 'TARGET_NOT_ELIGIBLE');
    assert.equal(result.requiresUserConfirmation, false);
  }
});
test('candidate ID ordering uses locale-independent code-point comparison', () => {
  const target = base({Date:'2026-12-05'});
  const ids = ['a-id', 'Z-id', 'A-id'].map((TransactionID, index) =>
    base({TransactionID, Date:'2026-12-04', Direction:'Credit', AccountID:`ACC-${index}`, Description:'unrelated'}));
  const result = findTransferCandidates({targetTransactionId:'TX-A', transactions:[target, ...ids]});
  assert.deepEqual(result.candidates.map((item) => item.transactionId), ['A-id','Z-id','a-id']);
});

test('transfer module contains no temporary decision markers or obsolete TЗ references', () => {
  const source = readFileSync(new URL('../js/transfer-detection.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /TEMPORARY|TЗ|§8\.3|§8\.5/);
});


test('confirmed Transfers record contains every required field and verified values', () => {
  const result = confirmTransferPair({
    debitTransactionId:'TX-A', creditTransactionId:'TX-B', transactions:pair(),
    confirmedBy:'operator-7', confirmedAt:'2026-12-04T09:30:00Z', idFactory:sequenceUuid(),
  });
  assert.equal(result.ok,true);
  assert.deepEqual(Object.keys(result.transfer), [
    'TransferID','FromTransactionID','ToTransactionID','Amount','Currency',
    'Status','ConfirmedAt','ConfirmedBy','CreatedAt','UpdatedAt',
  ]);
  assert.equal(result.transfer.Status,'Confirmed');
  assert.equal(result.transfer.Amount,12500);
  assert.equal(result.transfer.ConfirmedBy,'operator-7');
  assert.equal(result.transfer.TransferID,'00000000-0000-4000-8000-000000000001');
  assert.equal(result.transfer.FromTransactionID,'TX-A');
  assert.equal(result.transfer.ToTransactionID,'TX-B');
  assert.equal(result.transfer.Currency,'KZT');
  assert.equal(result.transfer.ConfirmedAt,'2026-12-04T09:30:00Z');
  assert.equal(result.transfer.CreatedAt,'2026-12-04T09:30:00Z');
  assert.equal(result.transfer.UpdatedAt,'2026-12-04T09:30:00Z');
});
