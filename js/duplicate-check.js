// Поиск совпадений (ТЗ, п. 8.4). Модуль ничего не удаляет и не решает за пользователя:
// он только создаёт записи для ImportDuplicates со статусом решения Pending.

const round2 = (n) => Math.round(n * 100) / 100;

/** Ключ составного сравнения: одинаковые банк, счёт, дата, сумма, валюта, направление. */
export function compositeKey(tx) {
  return [tx.bank.toLowerCase(), tx.accountId, tx.date, tx.amountMinor, tx.currency, tx.direction].join('|');
}

/** Похожесть описаний по словам (0..1). */
export function descriptionSimilarity(a, b) {
  const A = new Set(a.split(' ').filter(Boolean));
  const B = new Set(b.split(' ').filter(Boolean));
  if (A.size === 0 && B.size === 0) return 1;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return common / (A.size + B.size - common);
}

function addToMap(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * @param {Array} drafts    Черновики: нормализованная операция + draftId + fingerprint
 * @param {Array} existing  Подтверждённые операции: transactionId, importId, fingerprint, поля операции
 * @returns {Array} записи для листа ImportDuplicates
 */
export function findDuplicates(drafts, existing, { importId = null, idFactory = () => globalThis.crypto.randomUUID() } = {}) {
  const byFingerprint = new Map();
  const byComposite = new Map();
  for (const ex of existing) {
    addToMap(byFingerprint, ex.fingerprint, ex);
    addToMap(byComposite, compositeKey(ex), ex);
  }

  const records = [];
  const makeRecord = (draft, ex, matchMethod, matchScore, matchDetails) => ({
    duplicateCheckId: idFactory(),
    importId: importId ?? draft.importId ?? null,
    draftId: draft.draftId,
    existingTransactionId: ex?.transactionId ?? null,
    existingImportId: ex?.importId ?? null,
    matchMethod,
    matchScore,
    matchDetails,
    decision: 'Pending',
    reviewedAt: null,
    comment: '',
  });

  const firstInBatch = new Map(); // fingerprint -> первый черновик с таким хешем

  for (const draft of drafts) {
    const matchedIds = new Set();

    // 1. Полное совпадение fingerprint
    for (const ex of byFingerprint.get(draft.fingerprint) ?? []) {
      matchedIds.add(ex.transactionId);
      records.push(makeRecord(draft, ex, 'Fingerprint', 1, { matched: ['fingerprint'] }));
    }

    // 2. Составное совпадение (и SourceID как дополнительный признак)
    for (const ex of byComposite.get(compositeKey(draft)) ?? []) {
      if (matchedIds.has(ex.transactionId)) continue;

      const bothHaveSourceId = draft.sourceTransactionId && ex.sourceTransactionId;
      // Разные ID операций из банка — это разные операции, даже если дата и сумма совпали
      if (bothHaveSourceId && draft.sourceTransactionId !== ex.sourceTransactionId) continue;

      const sameSourceId = bothHaveSourceId && draft.sourceTransactionId === ex.sourceTransactionId;
      const similarity = descriptionSimilarity(draft.normalizedDescription, ex.normalizedDescription);
      const matched = ['bank', 'accountId', 'date', 'amount', 'currency', 'direction'];
      if (sameSourceId) matched.push('sourceTransactionId');

      records.push(makeRecord(
        draft, ex,
        sameSourceId ? 'SourceID' : 'Composite',
        sameSourceId ? 0.9 : round2(0.5 + 0.5 * similarity),
        { matched, descriptionSimilarity: round2(similarity) },
      ));
    }

    // 3. Одинаковые операции внутри одного импорта: помечается только вторая и далее
    const first = firstInBatch.get(draft.fingerprint);
    if (first) {
      records.push(makeRecord(draft, null, 'Fingerprint', 1,
        { matched: ['fingerprint'], withinImport: true, otherDraftId: first.draftId }));
    } else {
      firstInBatch.set(draft.fingerprint, draft);
    }
  }

  return records.sort((a, b) => b.matchScore - a.matchScore);
}
