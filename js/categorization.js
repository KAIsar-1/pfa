import { normalizeDescription } from './normalizer.js';
import { mapSheetRow } from './sheets-mapper.js';

const MATCH_ORDER = Object.freeze({ Exact: 0, Contains: 1, StartsWith: 2 });
const EMPTY_RESULT = (status, transactionId, reason, extra = {}) => ({
  status,
  transactionId,
  categoryId: null,
  subcategoryId: null,
  matchedRuleIds: [],
  reason,
  ...extra,
});

function mapCategory(category) {
  try { return mapSheetRow('Categories', category); } catch { return { ...category, __mappingInvalid: true }; }
}
function mapRule(rule) {
  try { return mapSheetRow('Rules', rule); } catch { return { ...rule, __mappingInvalid: true }; }
}
function priorityOf(rule) {
  const value = rule.Priority;
  if (value === null || value === undefined || value === '') return 50;
  const priority = Number(value);
  return Number.isInteger(priority) && priority >= 1 && priority <= 100 ? priority : null;
}
function findCategory(categories, id) {
  return categories.find((category) => category.CategoryID === id) ?? null;
}
function matchesRule(rule, description) {
  const active = rule.IsActive === true || (typeof rule.IsActive === 'string' && rule.IsActive.trim().toUpperCase() === 'TRUE');
  if (rule.Field !== 'Description' || !active) return false;
  const pattern = normalizeDescription(rule.Pattern);
  if (!pattern) return false;
  if (rule.MatchType === 'Exact') return description === pattern;
  if (rule.MatchType === 'Contains') return description.includes(pattern);
  if (rule.MatchType === 'StartsWith') return description.startsWith(pattern);
  return false;
}

/** Categorizes Expense/Income drafts using only active, schema-valid Rules. */
export function categorizeTransaction({
  transaction,
  rules = [],
  categories = [],
  explicitApply = false,
} = {}) {
  const tx = transaction ?? {};
  const transactionId = tx.TransactionID;

  if (tx.CategorySource === 'Manual' && tx.CategoryID != null) {
    return {
      status: 'PRESERVED_MANUAL', transactionId,
      categoryId: tx.CategoryID, subcategoryId: tx.SubcategoryID ?? null,
      categorySource: 'Manual', matchedRuleIds: [], reason: 'MANUAL_CATEGORY_PRESERVED',
    };
  }

  if (tx.Status === 'Archived' || !['Pending', 'Review', 'Confirmed'].includes(tx.Status)) {
    return EMPTY_RESULT('CONFIRMATION_REQUIRED', transactionId, 'UNSUPPORTED_OR_MISSING_STATUS');
  }
  if (tx.Status === 'Confirmed' && explicitApply !== true) {
    return EMPTY_RESULT('CONFIRMATION_REQUIRED', transactionId, 'EXPLICIT_APPLY_REQUIRED');
  }
  if (tx.Type !== 'Expense' && tx.Type !== 'Income') {
    return EMPTY_RESULT('SKIPPED_TYPE', transactionId, 'UNSUPPORTED_TRANSACTION_TYPE');
  }

  const description = normalizeDescription(tx.Description);
  const mappedRules = rules.map((rule) => {
    try { return mapRule(rule); } catch { return { ...rule, __mappingInvalid: true }; }
  });
  const mappedCategories = categories.map(mapCategory);
  const matching = [];
  const invalidMatchOrders = [];

  for (const rule of mappedRules) {
    if (!matchesRule(rule, description)) continue;
    if (!Object.hasOwn(MATCH_ORDER, rule.MatchType)) continue;
    const matchOrder = MATCH_ORDER[rule.MatchType];
    if (rule.__mappingInvalid) { invalidMatchOrders.push(matchOrder); continue; }
    if (rule.Direction != null && rule.Direction !== '' && !['Debit', 'Credit'].includes(rule.Direction)) {
      invalidMatchOrders.push(matchOrder);
      continue;
    }
    if (rule.Direction && rule.Direction !== tx.Direction) continue;

    const priority = priorityOf(rule);
    if (priority === null || !rule.CategoryID) {
      invalidMatchOrders.push(matchOrder);
      continue;
    }
    matching.push({ ...rule, _priority: priority });
  }

  if (!matching.length) {
    return invalidMatchOrders.length
      ? EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'INVALID_MATCHING_RULE')
      : EMPTY_RESULT('NO_MATCH', transactionId, 'NO_MATCH');
  }

  matching.sort((a, b) => MATCH_ORDER[a.MatchType] - MATCH_ORDER[b.MatchType] || b._priority - a._priority);
  const bestOrder = MATCH_ORDER[matching[0].MatchType];
  if (invalidMatchOrders.some((order) => order <= bestOrder)) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'INVALID_MATCHING_RULE');
  }
  const bestPriority = matching[0]._priority;
  const top = matching.filter((rule) => MATCH_ORDER[rule.MatchType] === bestOrder && rule._priority === bestPriority);
  const matchedRuleIds = top.map((rule) => rule.RuleID);
  const assignments = new Set(top.map((rule) => `${rule.CategoryID}\u0000${rule.SubcategoryID ?? ''}`));

  if (assignments.size > 1) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'AMBIGUOUS_TOP_RULES', { matchedRuleIds });
  }
  if (top.some((rule) => rule.RequiresReview === true)) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'REQUIRES_REVIEW', { matchedRuleIds });
  }

  const selected = top[0];
  const category = findCategory(mappedCategories, selected.CategoryID);
  if (!category || category.__mappingInvalid || category.IsActive !== true) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'INVALID_OR_INACTIVE_CATEGORY', { matchedRuleIds });
  }
  if (category.Type !== tx.Type) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'CATEGORY_TYPE_MISMATCH', { matchedRuleIds });
  }

  let subcategory = null;
  if (selected.SubcategoryID != null) {
    subcategory = findCategory(mappedCategories, selected.SubcategoryID);
    if (!subcategory || subcategory.__mappingInvalid || subcategory.IsActive !== true) {
      return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'INVALID_OR_INACTIVE_SUBCATEGORY', { matchedRuleIds });
    }
    if (subcategory.ParentCategoryID !== category.CategoryID) {
      return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'SUBCATEGORY_PARENT_MISMATCH', { matchedRuleIds });
    }
    if (subcategory.Type !== tx.Type) {
      return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'SUBCATEGORY_TYPE_MISMATCH', { matchedRuleIds });
    }
  }

  // Expense/Income direction guard also protects Family after category renames.
  if ((tx.Type === 'Expense' && tx.Direction !== 'Debit') || (tx.Type === 'Income' && tx.Direction !== 'Credit')) {
    return EMPTY_RESULT('REVIEW_REQUIRED', transactionId, 'TYPE_DIRECTION_MISMATCH', { matchedRuleIds });
  }

  return {
    status: 'APPLIED', transactionId,
    categoryId: category.CategoryID,
    subcategoryId: subcategory?.CategoryID ?? null,
    categorySource: 'Rule', matchedRuleIds,
    reason: 'DIRECTION_AND_DESCRIPTION_MATCH',
  };
}
