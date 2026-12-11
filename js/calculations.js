import { DIRECTION, TYPE } from './types.js';

// Все суммы здесь — целые числа тиынов. Валюты никогда не суммируются между собой.
//
// Ожидаемая форма операции (подтверждённая, из Transactions):
// { transactionId, date (ISO), amountMinor, currency, direction, type, categoryId,
//   transferId, relatedTransactionId, status }

/** 1250050 -> "12 500,50" (неразрывные пробелы между разрядами) */
export function formatMinor(minor) {
  const abs = Math.abs(minor);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  const frac = String(abs % 100).padStart(2, '0');
  return `${minor < 0 ? '-' : ''}${whole},${frac}`;
}

function emptySummary() {
  return {
    income: 0,
    expense: 0,
    financialResult: 0,     // income - expense (возвраты уже вычтены из expense)
    savingsRatePct: null,   // null, если доход равен нулю
    investment: 0,          // отдельная категория денежного потока
    linkedRefunds: 0,       // уже вычтены из expense
    unlinkedRefunds: 0,     // не влияют на расходы, показываются отдельно
    reviewRefunds: 0,       // часть возвратов выше суммы покупки: не учтена, на проверку
    confirmedTransfers: 0,  // перемещение между своими счетами; каждый TransferID один раз; не доход/расход
    unconfirmedTransfers: 0,// пустой TransferID: требуют проверки; не доход/расход до решения пользователя
    operationCount: 0,
  };
}

/**
 * В аналитике участвуют только подтверждённые операции (status === 'Confirmed').
 * Archived остаются в истории, Pending и Review — статусы черновиков (IndexedDB):
 * они не должны влиять на расчёты, даже если запись случайно попала в массив.
 * Запись без статуса тоже не считается (fail-closed): статус должен быть явным.
 */
function activeTransactions(transactions) {
  return transactions.filter((tx) => tx.status === 'Confirmed');
}


export const REFUND_STATE = Object.freeze({
  APPLIED: 'Applied',     // весь возврат уменьшает расходы категории исходной покупки
  UNLINKED: 'Unlinked',   // нет привязки к покупке: расходы не меняет
  REVIEW: 'Review',       // привязан, но часть суммы выше покупки: эта часть на проверку
});

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Решение по каждому возврату:
 * Map<transactionId возврата, { state, original, appliedMinor, excessMinor }>.
 *
 * Возврат учитывается, только если он привязан (relatedTransactionId) к активному
 * Expense в той же валюте. Возвратов на одну покупку может быть несколько. Они
 * обрабатываются по дате поступления, при равной дате — по transactionId.
 * Каждый возврат уменьшает расходы, пока не исчерпана сумма покупки; всё, что
 * выше неё, не учитывается и уходит на проверку (excessMinor). Превышение
 * поэтому относится к последнему возврату (и ко всем, что идут после него).
 */
export function resolveRefunds(transactions) {
  const active = activeTransactions(transactions);
  const byId = new Map(active.map((tx) => [tx.transactionId, tx]));
  const refunds = active
    .filter((tx) => tx.type === TYPE.REFUND)
    .sort((a, b) => compareText(a.date ?? '', b.date ?? '') || compareText(String(a.transactionId), String(b.transactionId)));

  const left = new Map(); // id покупки -> нераспределённый остаток, тиыны
  const resolved = new Map();

  for (const refund of refunds) {
    const original = refund.relatedTransactionId ? byId.get(refund.relatedTransactionId) : undefined;
    if (!original || original.type !== TYPE.EXPENSE || original.currency !== refund.currency) {
      resolved.set(refund.transactionId, { state: REFUND_STATE.UNLINKED, original: null, appliedMinor: 0, excessMinor: 0 });
      continue;
    }
    const remaining = left.get(original.transactionId) ?? original.amountMinor;
    const appliedMinor = Math.min(refund.amountMinor, remaining);
    const excessMinor = refund.amountMinor - appliedMinor;
    left.set(original.transactionId, remaining - appliedMinor);
    resolved.set(refund.transactionId, {
      state: excessMinor > 0 ? REFUND_STATE.REVIEW : REFUND_STATE.APPLIED,
      original,
      appliedMinor,
      excessMinor,
    });
  }
  return resolved;
}

/** Возвраты, у которых есть превышающая часть: её нужно проверить пользователю. */
export function findRefundsForReview(transactions) {
  const resolved = resolveRefunds(transactions);
  return activeTransactions(transactions).filter((tx) => resolved.get(tx.transactionId)?.excessMinor > 0);
}

/** Сводка по каждой валюте отдельно: { KZT: {...}, USD: {...} }. */
export function summarize(transactions) {
  const active = activeTransactions(transactions);
  const refunds = resolveRefunds(active);
  const result = {};
  const countedTransfers = new Set(); // валюта|TransferID: у пары две записи, считаем один раз

  for (const tx of active) {
    const s = (result[tx.currency] ??= emptySummary());
    const amount = tx.amountMinor;
    s.operationCount += 1;

    switch (tx.type) {
      case TYPE.INCOME:
        s.income += amount;
        break;
      case TYPE.EXPENSE:
        s.expense += amount;
        break;
      case TYPE.REFUND: {
        const r = refunds.get(tx.transactionId);
        if (r.state === REFUND_STATE.UNLINKED) {
          s.unlinkedRefunds += amount;
        } else {
          s.linkedRefunds += r.appliedMinor;
          s.expense -= r.appliedMinor;
          s.reviewRefunds += r.excessMinor;
        }
        break;
      }
      case TYPE.INVESTMENT:
        s.investment += amount;
        break;
      case TYPE.TRANSFER:
        if (tx.transferId) {
          const key = `${tx.currency}|${tx.transferId}`;
          if (!countedTransfers.has(key)) {
            countedTransfers.add(key);
            s.confirmedTransfers += amount;
          }
        } else {
          // Transfer остаётся вне доходов/расходов, пока пользователь не
          // подтвердит его назначение. Сам факт отсутствия TransferID
          // не превращает его автоматически в расход или доход.
          s.unconfirmedTransfers += amount;
        }
        break;
    }
  }

  for (const s of Object.values(result)) {
    s.financialResult = s.income - s.expense;
    s.savingsRatePct = s.income > 0 ? Math.round((s.financialResult * 1_000) / s.income) / 10 : null;
  }
  return result;
}

/**
 * Расходы по ключу (по умолчанию — категория): { KZT: { food: 12000, ... } }.
 * Учтённая часть возврата уменьшает категорию исходной покупки.
 */
export function expensesBy(transactions, keyFn = (tx) => tx.categoryId ?? 'uncategorized') {
  const active = activeTransactions(transactions);
  const refunds = resolveRefunds(active);
  const result = {};

  const add = (currency, key, value) => {
    const bucket = (result[currency] ??= {});
    bucket[key] = (bucket[key] ?? 0) + value;
  };

  for (const tx of active) {
    if (tx.type === TYPE.EXPENSE) {
      add(tx.currency, keyFn(tx), tx.amountMinor);
    } else if (tx.type === TYPE.REFUND) {
      const r = refunds.get(tx.transactionId);
      if (r.appliedMinor > 0) add(tx.currency, keyFn(r.original), -r.appliedMinor);
    }
  }
  return result;
}

/** Месяц операции: "2026-11". Операция без даты попадает в "undated", а не теряется. */
const monthOf = (tx) => (typeof tx.date === 'string' && tx.date.length >= 7 ? tx.date.slice(0, 7) : 'undated');

/**
 * Расходы по месяцам и категориям: { KZT: { '2026-11': { food: 12000 } } }.
 * Покупка учитывается в месяце своей даты, применённый возврат — в месяце
 * поступления денег (дата самого возврата), в категории исходной покупки.
 * Поэтому возврат из следующего месяца даёт отрицательное значение категории.
 */
export function expensesByMonth(transactions, keyFn = (tx) => tx.categoryId ?? 'uncategorized') {
  const active = activeTransactions(transactions);
  const refunds = resolveRefunds(active);
  const result = {};

  const add = (currency, month, key, value) => {
    const months = (result[currency] ??= {});
    const bucket = (months[month] ??= {});
    bucket[key] = (bucket[key] ?? 0) + value;
  };

  for (const tx of active) {
    if (tx.type === TYPE.EXPENSE) {
      add(tx.currency, monthOf(tx), keyFn(tx), tx.amountMinor);
    } else if (tx.type === TYPE.REFUND) {
      const r = refunds.get(tx.transactionId);
      if (r.appliedMinor > 0) add(tx.currency, monthOf(tx), keyFn(r.original), -r.appliedMinor);
    }
  }
  return result;
}
