import { normalizeTransaction, computeFingerprint, NormalizationError } from './normalizer.js';
import { validateTransaction, validateImport } from './validator.js';
import { findDuplicates } from './duplicate-check.js';

export class ImportBlockedError extends Error {
  constructor(message, report) {
    super(message);
    this.name = 'ImportBlockedError';
    this.report = report;
  }
}

const newId = () => globalThis.crypto.randomUUID();

/** Парсер -> нормализация -> fingerprint -> проверка -> черновики (ImportDraft). */
export async function buildDrafts(parsed, { importId, idFactory = newId, now = new Date() }) {
  const drafts = [];
  const rejected = [];
  const stamp = now.toISOString();

  for (let index = 0; index < parsed.length; index += 1) {
    try {
      const tx = normalizeTransaction(parsed[index]);
      const fingerprint = await computeFingerprint(tx);
      const check = validateTransaction(tx, { today: now });
      drafts.push({
        draftId: idFactory(),
        importId,
        ...tx,
        fingerprint,
        status: check.status, // Pending | Review
        validationErrors: check.errors,
        validationWarnings: check.warnings,
        userComment: '',
        createdAt: stamp,
        updatedAt: stamp,
      });
    } catch (error) {
      if (!(error instanceof NormalizationError)) throw error;
      rejected.push({ index, raw: parsed[index], error: error.message });
    }
  }
  return { drafts, rejected };
}

/**
 * Подготовка импорта к проверке пользователем. Ничего не пишет в Transactions.
 * @param {Array} parsed       Вывод парсера
 * @param {Object} options     importId, expected (данные выписки), existing (подтверждённые операции)
 */
export async function prepareImport(parsed, { importId = newId(), expected = {}, existing = [], now = new Date(), idFactory = newId } = {}) {
  const { drafts, rejected } = await buildDrafts(parsed, { importId, idFactory, now });

  const report = validateImport(drafts, {
    ...expected,
    unrecognizedRowCount: (expected.unrecognizedRowCount ?? 0) + rejected.length,
  });
  const duplicates = findDuplicates(drafts, existing, { importId, idFactory });

  return { importId, importStatus: 'Draft', drafts, rejected, duplicates, report };
}

/**
 * Подтверждение выбранных черновиков -> записи для Transactions.
 *
 * Идемпотентность: TransactionID = DraftID. Если такая операция уже есть в existing,
 * повторная отправка запроса её пропускает и второй записи не создаёт.
 *
 * @param {Object} prepared   Результат prepareImport (duplicates с актуальными решениями пользователя)
 * @param {Object} options    selectedDraftIds (по умолчанию все), allowPartial, existing, now
 */
export function confirmDrafts(prepared, { selectedDraftIds = null, allowPartial = false, existing = [], now = new Date() } = {}) {
  const { drafts, duplicates, report } = prepared;

  // ТЗ п. 9.3: при расхождениях импорт не завершается без явного решения пользователя
  if (!report.canAutoComplete && !allowPartial) {
    throw new ImportBlockedError(
      'Импорт не сходится с выпиской. Нужно исправить данные или явно разрешить частичный импорт.',
      report,
    );
  }

  const selected = selectedDraftIds ? new Set(selectedDraftIds) : null;
  const existingIds = new Set(existing.map((t) => t.transactionId));
  const blockedByDuplicate = new Set(
    duplicates.filter((d) => d.decision !== 'NotDuplicate').map((d) => d.draftId),
  );
  const stamp = now.toISOString();

  const transactions = [];
  const skipped = [];

  for (const draft of drafts) {
    if (selected && !selected.has(draft.draftId)) {
      skipped.push({ draftId: draft.draftId, reason: 'NotSelected' });
    } else if (existingIds.has(draft.draftId)) {
      skipped.push({ draftId: draft.draftId, reason: 'AlreadyConfirmed' });
    } else if (draft.validationErrors.length > 0) {
      skipped.push({ draftId: draft.draftId, reason: 'ValidationErrors' });
    } else if (blockedByDuplicate.has(draft.draftId)) {
      skipped.push({ draftId: draft.draftId, reason: 'Duplicate' });
    } else {
      transactions.push({
        transactionId: draft.draftId,
        sourceTransactionId: draft.sourceTransactionId,
        date: draft.date,
        time: draft.time,
        bank: draft.bank,
        accountId: draft.accountId,
        description: draft.description,
        normalizedDescription: draft.normalizedDescription,
        merchant: null,
        amountMinor: draft.amountMinor,
        currency: draft.currency,
        direction: draft.direction,
        type: draft.type,
        categoryId: null,
        subcategoryId: null,
        transferId: null,
        relatedTransactionId: null,
        fingerprint: draft.fingerprint,
        importId: draft.importId,
        comment: draft.userComment ?? '',
        status: 'Confirmed',
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
  }

  const problemSkips = skipped.filter((s) => s.reason !== 'AlreadyConfirmed').length;
  let importStatus = 'Draft';
  if (transactions.length > 0 || skipped.some((s) => s.reason === 'AlreadyConfirmed')) {
    importStatus = problemSkips > 0 || allowPartial || report.checks.length > 0 ? 'CompletedWithWarnings' : 'Completed';
  }

  return {
    transactions,
    skipped,
    log: {
      importId: prepared.importId,
      importStatus,
      importedCount: transactions.length,
      duplicateCount: skipped.filter((s) => s.reason === 'Duplicate').length,
      errorCount: report.checks.filter((c) => c.severity === 'error').length,
      warningCount: report.checks.filter((c) => c.severity === 'warning').length,
    },
  };
}
