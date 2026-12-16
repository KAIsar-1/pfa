/**
 * QUEUE-17: что требует решения пользователя. Без DOM и сети, операции — из operations-model.js (toItem).
 * Карточка — одно решение: пара перевода, операции с одинаковым описанием или один возврат.
 */
import { REVIEWED, appliedEvents } from '../js/change-history.js';
import { canPair, canRefund, editBlock } from '../js/transaction-edit.js';
import { isManualAccountRow, isWithdrawal } from '../js/cash-account.js';
import { depositKey, depositsOf, isDepositLeg, looksLikeDeposit } from '../js/deposit-account.js';
import { descriptionKey, isEditable, isLinked } from './operations-model.js';

export const KINDS = Object.freeze([['transfer', 'Переводы'], ['category', 'Без категории'], ['refund', 'Возвраты'], ['duplicate', 'Дубликаты']]);
const cell = (value) => (value == null ? '' : String(value));
const DAY = 86_400_000;
const dayOf = (item) => Date.parse(`${cell(item.values.Date)}T00:00:00.000Z`) / DAY;
const sizeOf = (card) => card.ops.reduce((sum, item) => sum + Math.abs(item.signed ?? 0), 0);

/** Операции, которые сейчас можно менять. Запрет зависит только от импорта, поэтому проверяется один раз на импорт. */
export function usableItems(items, { events = [], imports = [] } = {}) {
  const blocked = new Map();
  return items.filter((item) => {
    if (item.archived || item.values.Status !== 'Confirmed' || !isEditable(item)) return false;
    const key = cell(item.values.ImportID);
    if (!blocked.has(key)) blocked.set(key, Boolean(editBlock(item.values, { imports, events })));
    return !blocked.get(key);
  });
}

/** Когда пользователь ответил «второй стороны нет»; null — ещё не отвечал. */
function reviewTimes(items, events) {
  const byId = new Map();
  for (const event of events) {
    if (event.Field !== 'RelationshipStatus') continue;
    const id = cell(event.TransactionID);
    byId.set(id, [...(byId.get(id) ?? []), event]);
  }
  return (item) => {
    if (cell(item.values.RelationshipStatus) !== REVIEWED) return null;
    return cell(appliedEvents(item.values, byId.get(item.id) ?? [])[0]?.ChangedAt) || cell(item.values.UpdatedAt);
  };
}

/**
 * Найти возможные вторые стороны переводов: другой счёт, та же сумма и валюта, не больше 3 дней.
 * Зачисление в выписке банка записано как доход, поэтому подходят и доходы.
 * @returns {(item) => item[]} кандидаты для операции, ближайшие по дате сверху
 */
export function pairFinder(usable, events = []) {
  const reviewedAt = reviewTimes(usable, events);
  const free = usable.filter((item) => !isLinked(item) && item.signed && (item.type === 'Transfer' || (item.type === 'Income' && item.signed > 0)));
  const bySum = new Map();
  for (const item of free) {
    const key = `${item.currency}|${Math.abs(item.signed)}|${item.signed < 0 ? 'out' : 'in'}`;
    bySum.set(key, [...(bySum.get(key) ?? []), item]);
  }
  // Ответ «без пары» действует, пока не появится операция, которой тогда ещё не было.
  const settled = (item, other) => { const at = reviewedAt(item); return at !== null && cell(other.values.CreatedAt) <= at; };
  return (item, { all = false } = {}) => {
    if (!free.includes(item) || item.type !== 'Transfer') return [];
    const out = item.signed < 0;
    return (bySum.get(`${item.currency}|${Math.abs(item.signed)}|${out ? 'in' : 'out'}`) ?? [])
      .filter((other) => (out ? canPair(item.values, other.values) : canPair(other.values, item.values)) && (all || (!settled(item, other) && !settled(other, item))))
      .sort((a, b) => Math.abs(dayOf(a) - dayOf(item)) - Math.abs(dayOf(b) - dayOf(item)) || a.rowNumber - b.rowNumber);
  };
}

/** Покупки, за которые мог прийти возврат: сначала с похожим описанием, затем новые. */
export function purchasesFor(refund, usable) {
  const words = new Set(descriptionKey(refund).split(' ').filter((word) => word.length > 2));
  const near = (item) => (descriptionKey(item).split(' ').some((word) => words.has(word)) ? 1 : 0);
  return usable.filter((item) => canRefund(item.values, refund.values)).map((item) => ({ item, near: near(item) }))
    .sort((a, b) => b.near - a.near || dayOf(b.item) - dayOf(a.item) || b.item.rowNumber - a.item.rowNumber).map((entry) => entry.item);
}

function groups(list, kind) {
  const map = new Map();
  for (const item of list) {
    // Без описания операции ничем не связаны: каждая — отдельная карточка.
    const key = `${kind}|${item.currency}|${item.values.Direction}|${descriptionKey(item) || item.id}`;
    const card = map.get(key) ?? { kind, key, ops: [] };
    card.ops.push(item);
    map.set(key, card);
  }
  return [...map.values()].map((card) => ({ ...card, ops: card.ops.sort((a, b) => dayOf(b) - dayOf(a) || b.rowNumber - a.rowNumber) }));
}

/**
 * Карточки проверки: снятия наличных, пары переводов, возвраты, переводы по описанию, расходы без категории; внутри — крупные сверху.
 * @param {Object[]} items  операции (toItem)
 * @param {{ events: Object[], imports: Object[], accounts?: Set<string> }} context  accounts пуст — все счета
 */
export function reviewCards(items, { events = [], imports = [], accounts = new Set() } = {}) {
  const usable = usableItems(items, { events, imports });
  const isReviewed = (item) => cell(item.values.RelationshipStatus) === REVIEWED;
  const find = pairFinder(usable, events);
  const used = new Set();
  const pairs = [];
  const withdrawals = [];
  // Сначала списания, затем зачисления без своей пары; каждая операция — не больше чем в одной карточке.
  const transfers = usable.filter((item) => item.type === 'Transfer' && !isLinked(item));
  // Снятие — само по себе вопрос: совпадение суммы с пополнением другого счёта случайно.
  for (const item of transfers) {
    if (!isWithdrawal(item.values) || isReviewed(item)) continue;
    used.add(item);
    withdrawals.push({ kind: 'transfer', key: `cash|${item.id}`, cash: true, ops: [item] });
  }
  // Депозиты без выписок (16.12.2026): перевод, похожий на депозит или такой же, какой уже связывали с депозитом.
  const deposits = [];
  const remembered = depositMemory(items);
  if (depositsOf(items.map((item) => item.values)).length) {
    for (const item of transfers) {
      if (used.has(item) || isReviewed(item) || isManualAccountRow(item.values) || cell(item.values.ImportID) === '' || item.currency !== 'KZT') continue;
      const suggested = remembered.get(memoryKey(item)) ?? '';
      if (!suggested && !looksLikeDeposit(item.description)) continue;
      used.add(item);
      deposits.push({ kind: 'transfer', key: `deposit|${item.id}`, deposit: true, suggested, ops: [item] });
    }
  }
  for (const item of [...transfers.filter((entry) => entry.signed < 0), ...transfers.filter((entry) => entry.signed > 0)]) {
    if (used.has(item)) continue;
    const options = find(item).filter((other) => !used.has(other));
    if (!options.length) continue;
    used.add(item);
    used.add(options[0]);
    pairs.push({ kind: 'transfer', key: `pair|${item.id}`, pair: true, ops: [item, options[0]], options });
  }
  const purchases = new Map(items.map((item) => [item.id, item]));
  const refunds = usable.filter((item) => {
    if (item.type !== 'Refund') return false;
    const purchase = purchases.get(cell(item.values.RelatedTransactionID));
    if (cell(item.values.RelatedTransactionID)) return !purchase || !canRefund(purchase.values, item.values);
    return !isReviewed(item);
  }).map((item) => ({ kind: 'refund', key: `refund|${item.id}`, ops: [item] }));
  const bySize = (list) => list.sort((a, b) => sizeOf(b) - sizeOf(a));
  const cards = [
    ...bySize(withdrawals), ...bySize(deposits), ...bySize(pairs), ...bySize(refunds),
    ...bySize(groups(transfers.filter((item) => !used.has(item) && !isReviewed(item)), 'transfer')),
    ...bySize(groups(usable.filter((item) => item.type === 'Expense' && !item.categoryId), 'category')),
  ];
  return accounts.size ? cards.filter((card) => card.ops.some((item) => accounts.has(item.accountKey))) : cards;
}


/** Перевод на карте узнаётся по банку, направлению и описанию. */
const memoryKey = (item) => `${cell(item.values.Bank)}|${item.signed < 0 ? 'out' : 'in'}|${cell(item.values.NormalizedDescription) || item.description}`;
/** Какой депозит выбирали для таких же переводов раньше: ключ перевода -> ключ депозита (последний выбор). */
export function depositMemory(items) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const memory = new Map();
  for (const item of items) {
    const values = item.values;
    if (!isDepositLeg(values) || values.Status !== 'Confirmed' || !cell(values.TransferID)) continue;
    const id = cell(values.TransactionID);
    const head = [`${values.AccountID}-in-`, `${values.AccountID}-out-`].find((prefix) => id.startsWith(prefix));
    const source = byId.get(id.slice(head.length));
    if (source) memory.set(memoryKey(source), depositKey(values.Bank, values.AccountID));
  }
  return memory;
}
