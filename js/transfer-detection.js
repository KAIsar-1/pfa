import { normalizeDescription } from './normalizer.js';

const DEFAULT_WINDOW_DAYS = 3;
const STOP_WORDS = new Set([
  'перевод', 'между', 'счетами', 'счета', 'на', 'со', 'с', 'от', 'для', 'по',
  'карта', 'карту', 'счет', 'счёт', 'операция', 'платеж', 'платёж', 'банк',
  'transfer', 'between', 'account', 'accounts', 'to', 'from', 'payment', 'card',
]);

const isEmptyTransferId = (value) => value == null || String(value).trim() === '';
const dayNumber = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value
    ? NaN
    : Math.floor(date.getTime() / 86400000);
};
const oppositeDirections = (a, b) =>
  (a === 'Debit' && b === 'Credit') || (a === 'Credit' && b === 'Debit');
const pairKey = (a, b) => [String(a), String(b)].sort().join('|');
const compareCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// NeedsReview blocks repeat suggestions; Cancelled does not.
function isActiveTransferRecord(transfer) {
  return ['Confirmed', 'NeedsReview'].includes(transfer?.Status) && Boolean(transfer?.TransferID);
}

function linkedTransactionIds(transfers = []) {
  const ids = new Set();
  for (const transfer of transfers) {
    if (!isActiveTransferRecord(transfer)) continue;
    if (transfer.FromTransactionID) ids.add(transfer.FromTransactionID);
    if (transfer.ToTransactionID) ids.add(transfer.ToTransactionID);
  }
  return ids;
}

function descriptionMatch(a, b) {
  const left = normalizeDescription(a);
  const right = normalizeDescription(b);
  if (left && right && left === right) return 'EXACT';
  if (left && right && (left.includes(right) || right.includes(left))) return 'CONTAINS';
  const tokensA = new Set(left.split(' ').filter((token) => token.length >= 3 && !STOP_WORDS.has(token)));
  const tokensB = new Set(right.split(' ').filter((token) => token.length >= 3 && !STOP_WORDS.has(token)));
  if ([...tokensA].some((token) => tokensB.has(token))) return 'TOKEN_OVERLAP';
  return 'NONE';
}

const MATCH_ORDER = Object.freeze({ EXACT: 0, CONTAINS: 1, TOKEN_OVERLAP: 2, NONE: 3 });

// A missing or non-matching description uses DESCRIPTION_NO_MATCH.
function reasonsFor(match) {
  const reasons = [
    'SAME_AMOUNT', 'SAME_CURRENCY', 'OPPOSITE_DIRECTION',
    'DIFFERENT_ACCOUNT', 'DATE_WITHIN_WINDOW',
  ];
  if (match === 'EXACT') reasons.push('DESCRIPTION_EXACT');
  else if (match === 'CONTAINS') reasons.push('DESCRIPTION_CONTAINS');
  else if (match === 'TOKEN_OVERLAP') reasons.push('DESCRIPTION_TOKEN_OVERLAP');
  else reasons.push('DESCRIPTION_NO_MATCH');
  return reasons;
}

function validTransferTransaction(tx) {
  return tx?.Status === 'Confirmed' && tx?.Type === 'Transfer' && isEmptyTransferId(tx.TransferID);
}

/**
 * Finds possible opposite-side transactions. Search never creates or assigns TransferID.
 * Variant A: an empty TransferID means that the pair has not yet been confirmed.
 */
export function findTransferCandidates({
  targetTransactionId,
  transactions = [],
  transfers = [],
  rejectedCandidateKeys = [],
  windowDays = DEFAULT_WINDOW_DAYS,
} = {}) {
  const target = transactions.find((tx) => tx.TransactionID === targetTransactionId);
  if (!target || target.Status !== 'Confirmed' || target.Type !== 'Transfer') {
    return {
      status: 'TARGET_NOT_ELIGIBLE', targetTransactionId, candidates: [],
      requiresUserConfirmation: false,
    };
  }

  const linkedIds = linkedTransactionIds(transfers);
  if (!isEmptyTransferId(target.TransferID) || linkedIds.has(target.TransactionID)) {
    return {
      status: 'ALREADY_LINKED', targetTransactionId, candidates: [],
      requiresUserConfirmation: false,
    };
  }

  const targetDay = dayNumber(target.Date);
  // A target with invalid amount or date is ineligible, not a valid search with no candidates.
  if (!Number.isSafeInteger(target.Amount) || target.Amount <= 0 || !Number.isFinite(targetDay)) {
    return { status: 'TARGET_NOT_ELIGIBLE', targetTransactionId, candidates: [], requiresUserConfirmation: false };
  }
  const window = Number.isInteger(windowDays) && windowDays >= 0 ? windowDays : DEFAULT_WINDOW_DAYS;
  const rejected = new Set(rejectedCandidateKeys);
  const found = [];

  for (const candidate of transactions) {
    if (candidate.TransactionID === target.TransactionID || !validTransferTransaction(candidate)) continue;
    if (linkedIds.has(candidate.TransactionID)) continue;
    if (candidate.AccountID === target.AccountID) continue;
    if (!Number.isSafeInteger(candidate.Amount) || candidate.Amount <= 0 || candidate.Amount !== target.Amount) continue;
    if (candidate.Currency !== target.Currency) continue;
    if (!oppositeDirections(candidate.Direction, target.Direction)) continue;
    const candidateDay = dayNumber(candidate.Date);
    if (!Number.isFinite(candidateDay)) continue;
    const dateDiffDays = Math.abs(candidateDay - targetDay);
    if (dateDiffDays > window) continue;
    if (rejected.has(pairKey(target.TransactionID, candidate.TransactionID))) continue;

    const match = descriptionMatch(target.Description, candidate.Description);
    found.push({
      transactionId: candidate.TransactionID,
      dateDiffDays,
      descriptionMatch: match,
      _matchOrder: MATCH_ORDER[match],
      reasons: reasonsFor(match),
    });
  }

  // Rank reflects description quality;
  // equal ranks are ordered by date distance, then candidate date and immutable ID.
  found.sort((a, b) => a._matchOrder - b._matchOrder ||
    a.dateDiffDays - b.dateDiffDays ||
    compareCodePoint(
      transactions.find((tx) => tx.TransactionID === a.transactionId).Date,
      transactions.find((tx) => tx.TransactionID === b.transactionId).Date,
    ) ||
    compareCodePoint(String(a.transactionId), String(b.transactionId)));
  const candidates = found.map(({ _matchOrder, ...candidate }) => ({ ...candidate, rank: _matchOrder + 1 }));
  return {
    status: candidates.length ? 'CANDIDATES_FOUND' : 'NO_CANDIDATES',
    targetTransactionId,
    candidates,
    requiresUserConfirmation: true,
  };
}

function pairValidation(debit, credit, transfers, windowDays = DEFAULT_WINDOW_DAYS) {
  if (!debit || !credit) return 'PAIR_REVALIDATION_FAILED';
  const linkedIds = linkedTransactionIds(transfers);
  if (
    !isEmptyTransferId(debit.TransferID) || !isEmptyTransferId(credit.TransferID) ||
    linkedIds.has(debit.TransactionID) || linkedIds.has(credit.TransactionID)
  ) return 'ALREADY_LINKED';

  const debitDay = dayNumber(debit.Date);
  const creditDay = dayNumber(credit.Date);
  const window = Number.isInteger(windowDays) && windowDays >= 0 ? windowDays : DEFAULT_WINDOW_DAYS;
  const valid = debit.TransactionID !== credit.TransactionID &&
    debit.Direction === 'Debit' && credit.Direction === 'Credit' &&
    debit.AccountID !== credit.AccountID &&
    Number.isSafeInteger(debit.Amount) && debit.Amount > 0 && debit.Amount === credit.Amount &&
    debit.Currency === credit.Currency &&
    debit.Status === 'Confirmed' && credit.Status === 'Confirmed' &&
    debit.Type === 'Transfer' && credit.Type === 'Transfer' &&
    Number.isFinite(debitDay) && Number.isFinite(creditDay) &&
    Math.abs(debitDay - creditDay) <= window;
  return valid ? null : 'PAIR_REVALIDATION_FAILED';
}

/**
 * Revalidates both current records and returns a write plan; it does not persist anything.
 * idFactory is an optional deterministic-test seam; production defaults to randomUUID().
 */
export function confirmTransferPair({
  debitTransactionId,
  creditTransactionId,
  transactions = [],
  transfers = [],
  confirmedBy,
  confirmedAt,
  idFactory = () => globalThis.crypto.randomUUID(),
  windowDays = DEFAULT_WINDOW_DAYS,
} = {}) {
  const debit = transactions.find((tx) => tx.TransactionID === debitTransactionId);
  const credit = transactions.find((tx) => tx.TransactionID === creditTransactionId);
  const code = pairValidation(debit, credit, transfers, windowDays);
  const isoMatch = typeof confirmedAt === 'string'
    ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(confirmedAt)
    : null;
  const normalizedIso = isoMatch
    ? `${isoMatch[1]}.${(isoMatch[2] ?? '').padEnd(3, '0')}Z`
    : null;
  const validConfirmedAt = Boolean(isoMatch && Number.isFinite(Date.parse(confirmedAt)) &&
    new Date(confirmedAt).toISOString() === normalizedIso);
  if (!code && (typeof confirmedBy !== 'string' || !confirmedBy.trim())) {
    return { ok: false, code: 'CONFIRMED_BY_REQUIRED', message: 'Для подтверждения пары требуется идентификатор пользователя.' };
  }
  if (!code && !validConfirmedAt) {
    return { ok: false, code: 'INVALID_CONFIRMED_AT', message: 'confirmedAt должен быть корректной датой и временем ISO 8601 UTC.' };
  }
  if (code) {
    return { ok: false, code, message: code === 'ALREADY_LINKED' ? 'Одна из операций уже связана с переводом.' : 'Пара не прошла повторную проверку актуальных данных.' };
  }

  // Build a complete transfer and audit-event write plan from the confirmed pair.
  const generatedIds = Array.from({ length: 5 }, () => idFactory());
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (generatedIds.some((id) => typeof id !== 'string' || !uuidPattern.test(id)) || new Set(generatedIds).size !== generatedIds.length) {
    return { ok: false, code: 'ID_GENERATION_FAILED', message: 'Не удалось создать уникальные UUID для связи и журнала изменений.' };
  }
  const [transferId, changeGroupId, ...changeIds] = generatedIds;
  const changedAt = confirmedAt;
  const transfer = {
    TransferID: transferId,
    FromTransactionID: debit.TransactionID,
    ToTransactionID: credit.TransactionID,
    Amount: debit.Amount,
    Currency: debit.Currency,
    Status: 'Confirmed',
    ConfirmedAt: confirmedAt,
    ConfirmedBy: confirmedBy.trim(),
    CreatedAt: confirmedAt,
    UpdatedAt: confirmedAt,
  };
  return {
    ok: true,
    transfer,
    transactionUpdates: [
      { TransactionID: debit.TransactionID, TransferID: transferId },
      { TransactionID: credit.TransactionID, TransferID: transferId },
    ],
    changeLogEvents: [
      { ChangeID: changeIds[0], ChangeGroupID: changeGroupId, EntityType: 'Transfer', EntityID: transferId, TransactionID: debit.TransactionID, Field: 'Status', OldValue: '', NewValue: 'Confirmed', ChangeType: 'Link', ChangedAt: changedAt, ChangedBy: confirmedBy.trim(), Source: 'UI / UserAction', RelatedEntityType: 'Transaction', RelatedEntityID: credit.TransactionID, Reason: 'USER_CONFIRMED_TRANSFER_PAIR' },
      { ChangeID: changeIds[1], ChangeGroupID: changeGroupId, EntityType: 'Transaction', EntityID: debit.TransactionID, TransactionID: debit.TransactionID, Field: 'TransferID', OldValue: '', NewValue: transferId, ChangeType: 'Link', ChangedAt: changedAt, ChangedBy: confirmedBy.trim(), Source: 'UI / UserAction', RelatedEntityType: 'Transfer', RelatedEntityID: transferId, Reason: 'USER_CONFIRMED_TRANSFER_PAIR' },
      { ChangeID: changeIds[2], ChangeGroupID: changeGroupId, EntityType: 'Transaction', EntityID: credit.TransactionID, TransactionID: credit.TransactionID, Field: 'TransferID', OldValue: '', NewValue: transferId, ChangeType: 'Link', ChangedAt: changedAt, ChangedBy: confirmedBy.trim(), Source: 'UI / UserAction', RelatedEntityType: 'Transfer', RelatedEntityID: transferId, Reason: 'USER_CONFIRMED_TRANSFER_PAIR' },
    ],
  };
}
