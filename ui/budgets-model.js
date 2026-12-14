/**
 * QUEUE-20 (W66): план и факт без DOM и сети.
 * Суммы — целые тиыны, валюты не складываются. Расходы считаются так же, как на «Главной» (periodTotals).
 * Общий лимит — в тенге и сравнивается с расходами всех счетов; лимит по счёту — с расходами этого счёта в его валюте
 * и в общий итог второй раз не входит. При фильтре по счетам общий лимит по счетам не делится: он виден, но не сравнивается.
 */
import { ALL_ACCOUNTS_CURRENCY, budgetKey, isMonth, toBudget } from '../js/budgets.js';
import { accountViews } from './accounts-model.js';
import { NO_CATEGORY, homeMonths, monthEnd, periodTotals, previousMonth } from './home-model.js';
import { categoryLook, refundsOf } from './operations-model.js';

export const NEAR = 0.9;
export const MONTHS_SHOWN = 12;
const cell = (value) => (value == null ? '' : String(value));
export const nextMonth = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7);

/**
 * Строки листа -> лимиты. Не показываются, но сосчитаны в skipped: без категории, месяца или суммы, общий лимит не в тенге
 * и второй лимит на те же месяц, категорию и счёт. Такое бывает только после ручной правки листа.
 */
export function readBudgets(rows) {
  const all = rows.map(toBudget);
  const seen = new Set();
  const budgets = all.filter((row) => {
    const isGood = row.id && isMonth(row.month) && row.categoryId && Number.isSafeInteger(row.limit) && row.limit > 0
      && (row.accountId || row.currency === ALL_ACCOUNTS_CURRENCY) && !seen.has(budgetKey(row));
    if (isGood) seen.add(budgetKey(row));
    return isGood;
  });
  return { budgets, skipped: all.length - budgets.length };
}

export const lookOf = (categories, id) => (id === NO_CATEGORY ? { text: 'Без категории', tone: 'none' } : categoryLook(categories, id));

/** Насколько исчерпан лимит: '' | 'near' | 'over'. */
export const levelOf = (fact, limit) => (fact > limit ? 'over' : fact >= limit * NEAR ? 'near' : '');

/**
 * @param {Object[]} items  операции (toItem) без операций отменённых импортов
 * @param {{ categories, imports, events, accounts }} context
 * @param {Object[]} rows   строки листа Budgets
 * @param {{ accounts?: Set<string>, today: string }} options  пустой accounts — все счета; today — YYYY-MM-DD
 */
export function budgetBook(items, context, rows, { accounts = new Set(), today }) {
  const { budgets: all, skipped } = readBudgets(rows);
  const views = accountViews(items, context);
  const hidden = new Set(views.filter((view) => !view.active).map((view) => view.accountId));
  const shownAccounts = views.filter((view) => view.active);
  for (const view of shownAccounts) hidden.delete(view.accountId);
  const budgets = all.filter((row) => !hidden.has(row.accountId)); // скрытые счета видны только в «Счетах»
  const isFiltered = accounts.size > 0;
  const chosen = new Set(shownAccounts.filter((view) => accounts.has(view.key)).map((view) => view.accountId));
  // Под фильтром по счетам не в тенге — их валюта; иначе тенге.
  const currencies = shownAccounts.filter((view) => accounts.has(view.key)).map((view) => view.currency);
  const currency = isFiltered && currencies.length && !currencies.includes(ALL_ACCOUNTS_CURRENCY) ? [...currencies].sort()[0] : ALL_ACCOUNTS_CURRENCY;

  const refunds = refundsOf(items);
  const groups = new Map(); // месяц -> операции
  for (const item of items) if (item.month) groups.set(item.month, [...(groups.get(item.month) ?? []), item]);
  const cache = new Map();
  /** Расходы месяца по категориям. accountId — один счёт, filtered — выбранные счета, иначе все. */
  function spending(month, { accountId = null, filtered = false, code = ALL_ACCOUNTS_CURRENCY } = {}) {
    const key = [month, accountId, filtered, code].join('|');
    if (!cache.has(key)) {
      const list = (groups.get(month) ?? []).filter((item) => (accountId === null ? !filtered || !isFiltered || accounts.has(item.accountKey) : item.account === accountId));
      cache.set(key, periodTotals(list, refunds, code));
    }
    return cache.get(key);
  }
  const factOf = (budget) => spending(budget.month, { accountId: budget.accountId || null, code: budget.currency }).byCategory.get(budget.categoryId) ?? 0;
  const inMonth = (month) => budgets.filter((row) => row.month === month);
  const labelOf = (id) => shownAccounts.find((view) => view.accountId === id)?.label ?? id;

  const withData = homeMonths(items);
  const current = today.slice(0, 7);
  const latest = withData[0] ?? current;
  const year = Number(current.slice(0, 4));
  const isNear = (id) => Math.abs(Number(id.slice(0, 4)) - year) <= 20; // опечатка в году не растягивает список на века
  const known = [...withData, ...budgets.map((row) => row.month)].filter(isNear).concat(current, nextMonth(current)).sort();
  const months = []; // подряд, старые первыми
  for (let month = known[0]; month <= known.at(-1); month = nextMonth(month)) months.push(month);

  const row = (budget, fact, isCompared = true) => ({
    budget, categoryId: budget.categoryId, look: lookOf(context.categories, budget.categoryId), account: budget.accountId ? labelOf(budget.accountId) : '',
    limit: budget.limit, currency: budget.currency, fact, isCompared, level: isCompared ? levelOf(fact, budget.limit) : '', total: isCompared ? fact : factOf(budget),
  });
  const byUsage = (a, b) => b.total / b.limit - a.total / a.limit || a.look.text.localeCompare(b.look.text, 'ru');

  /** Экран одного месяца. */
  function month(id) {
    const own = inMonth(id);
    const scope = spending(id, { filtered: true, code: currency });
    const everywhere = spending(id);
    const general = own.filter((item) => !item.accountId).map((item) => row(item, isFiltered ? scope.byCategory.get(item.categoryId) ?? 0 : factOf(item), !isFiltered)).sort(byUsage);
    const byAccount = own.filter((item) => item.accountId && (!isFiltered || chosen.has(item.accountId))).map((item) => row(item, factOf(item))).sort(byUsage);
    const plan = general.reduce((sum, item) => sum + item.limit, 0);
    // Общий лимит — только в тенге. Под фильтром категорию закрывает и лимит выбранного счёта.
    const covered = new Set([...(currency === ALL_ACCOUNTS_CURRENCY ? general : []), ...(isFiltered ? byAccount : [])].map((item) => item.categoryId));
    const unplanned = [...scope.byCategory].filter(([category, minor]) => minor > 0 && !covered.has(category)).sort((a, b) => b[1] - a[1])
      .map(([category, minor]) => ({ categoryId: category, look: lookOf(context.categories, category), fact: minor, currency }));
    const before = previousMonth(id);
    const taken = new Set(own.map(budgetKey));
    const usable = new Set(context.categories.filter((item) => item.Type === 'Expense').map((item) => cell(item.CategoryID)));
    return {
      month: id, general, byAccount, unplanned, plan, currency,
      // Итог — по категориям с общим лимитом и по всем счетам; без плана показываются все расходы.
      fact: plan ? general.reduce((sum, item) => sum + item.total, 0) : everywhere.expense,
      others: [...new Set((groups.get(id) ?? []).map((item) => item.currency))].filter((code) => code !== ALL_ACCOUNTS_CURRENCY)
        .map((code) => ({ currency: code, expense: spending(id, { code }).expense })).filter((item) => item.expense > 0),
      before, copy: inMonth(before).filter((item) => usable.has(item.categoryId)).map(({ id: old, ...item }) => ({ ...item, month: id })).filter((item) => !taken.has(budgetKey(item))),
    };
  }

  /** Лимиты вида «По месяцам»: без фильтра — общие, с фильтром — лимиты выбранных счетов в валюте экрана. */
  const comparable = (id) => inMonth(id).filter((item) => item.currency === currency && (isFiltered ? chosen.has(item.accountId) : !item.accountId));
  const rowsShown = months.filter((id) => withData.includes(id) || inMonth(id).length).slice(-MONTHS_SHOWN);
  const sum = (list, read) => list.reduce((total, item) => total + read(item), 0);
  const byMonth = () => rowsShown.map((id) => {
    const limits = comparable(id);
    return { month: id, hasPlan: limits.length > 0, plan: sum(limits, (item) => item.limit), fact: limits.length ? sum(limits, factOf) : spending(id, { filtered: true, code: currency }).expense };
  });
  /** Одна клетка «категория × месяц». accounts — чьи расходы в ней: пустой массив — все выбранные. */
  function cellOf(id, category) {
    const limits = comparable(id).filter((item) => item.categoryId === category);
    const general = isFiltered ? inMonth(id).find((item) => !item.accountId && item.categoryId === category) : null;
    const plan = sum(limits, (item) => item.limit);
    const fact = limits.length ? sum(limits, factOf) : spending(id, { filtered: true, code: currency }).byCategory.get(category) ?? 0;
    const ids = new Set(limits.map((item) => item.accountId).filter(Boolean));
    return { month: id, category, plan, fact, hasPlan: limits.length > 0, isOver: limits.length > 0 && fact > plan, general: general?.limit ?? null, accounts: ids.size ? shownAccounts.filter((view) => ids.has(view.accountId)).map((view) => view.key) : [...accounts] };
  }
  /** Категории, у которых за эти месяцы были лимит или расход: больше потрачено — выше, «Без категории» последней. */
  function categoryIds() {
    const totals = new Map();
    for (const id of rowsShown) {
      for (const [category, minor] of spending(id, { filtered: true, code: currency }).byCategory) totals.set(category, (totals.get(category) ?? 0) + minor);
      for (const item of inMonth(id)) if (!item.accountId || !isFiltered || chosen.has(item.accountId)) totals.set(item.categoryId, totals.get(item.categoryId) ?? 0);
    }
    return [...totals].sort((a, b) => Number(a[0] === NO_CATEGORY) - Number(b[0] === NO_CATEGORY) || b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([id]) => id);
  }

  return {
    budgets, skipped, months, latest, currency, isFiltered, accounts: shownAccounts, rowsShown,
    month, byMonth, cellOf, categoryIds, labelOf,
    /** Неполный месяц: выписки кончаются раньше него. '' — полный или данных нет. */
    partialUntil: (id, range) => (range.to && id === range.to.slice(0, 7) && range.to < monthEnd(id) ? range.to : ''),
    /** Лимиты, где потрачено не меньше 90%: самые исчерпанные сверху. */
    onEdge: (id) => { const data = month(id); return [...data.general, ...data.byAccount].filter((item) => item.level).sort(byUsage); },
  };
}
