import test from 'node:test';
import assert from 'node:assert/strict';
import { categorizeTransaction } from '../js/categorization.js';

const categories = [
  { CategoryID:'food', Name:'Переименованная категория', ParentCategoryID:'', Type:'Expense', IsActive:'TRUE' },
  { CategoryID:'food-sub', Name:'Подкатегория', ParentCategoryID:'food', Type:'Expense', IsActive:'TRUE' },
  { CategoryID:'income', Name:'Доход', ParentCategoryID:'', Type:'Income', IsActive:'TRUE' },
  { CategoryID:'income-sub', Name:'Подкатегория дохода', ParentCategoryID:'income', Type:'Income', IsActive:'TRUE' },
  { CategoryID:'other-sub', Name:'Чужая подкатегория', ParentCategoryID:'income', Type:'Income', IsActive:'TRUE' },
];
const rule = (overrides = {}) => ({ RuleID:'R-1', Field:'Description', MatchType:'Contains', Pattern:'магазин', Direction:'Debit', CategoryID:'food', SubcategoryID:'food-sub', Priority:'80', RequiresReview:'FALSE', IsActive:'TRUE', ...overrides });
const tx = (overrides = {}) => ({ TransactionID:'TX-1', Description:'Покупка в магазине', NormalizedDescription:'совсем другое описание', Direction:'Debit', Type:'Expense', Status:'Pending', ...overrides });
const run = (transaction = tx(), rules = [rule()], cats = categories) => categorizeTransaction({ transaction, rules, categories: cats });

test('TRUE/FALSE strings are mapped and Description, not NormalizedDescription, is matched', () => {
  const result = run(); assert.equal(result.status, 'APPLIED'); assert.equal(result.categoryId, 'food');
});
test('renaming a category does not disable its type/direction safeguards', () => {
  const result = run(tx({ Direction:'Credit', Type:'Income' }), [rule({ Direction:'', CategoryID:'food', SubcategoryID:'food-sub' })]);
  assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.reason, 'CATEGORY_TYPE_MISMATCH');
});
test('category Type must match transaction Type', () => {
  const result = run(tx({ Type:'Income', Direction:'Credit' }), [rule({ Direction:'', CategoryID:'food', SubcategoryID:'food-sub' })]);
  assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.reason, 'CATEGORY_TYPE_MISMATCH');
});
test('subcategory must belong to selected parent', () => {
  const result = run(tx(), [rule({ SubcategoryID:'other-sub' })]);
  assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.reason, 'SUBCATEGORY_PARENT_MISMATCH');
});
test('rule without CategoryID cannot return APPLIED with null category', () => {
  const result = run(tx(), [rule({ CategoryID:'' })]);
  assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.reason, 'INVALID_MATCHING_RULE'); assert.equal(result.categoryId, null);
});
test('Archived and missing-status transactions are not automatically categorized', () => {
  for (const transaction of [tx({ Status:'Archived' }), (() => { const x=tx(); delete x.Status; return x; })()]) {
    const result = run(transaction); assert.notEqual(result.status, 'APPLIED');
  }
});
test('empty Priority defaults to 50; invalid Priority values are excluded', () => {
  const empty = run(tx(), [rule({ Priority:'' })]); assert.equal(empty.status, 'APPLIED');
  for (const Priority of ['0','101','2.5','not-a-number']) {
    const result = run(tx(), [rule({ Priority })]); assert.equal(result.status, 'REVIEW_REQUIRED', String(Priority));
  }
});
test('Priority 1 and 100 are valid and higher Priority wins within MatchType', () => {
  const low = rule({ RuleID:'R-low', Priority:'1', CategoryID:'food' });
  const high = rule({ RuleID:'R-high', Priority:'100', CategoryID:'food', SubcategoryID:null });
  const result = run(tx(), [low, high]); assert.deepEqual(result.matchedRuleIds, ['R-high']);
});
test('a higher-priority Contains rule cannot outrank Exact', () => {
  const exact = rule({ RuleID:'R-exact', MatchType:'Exact', Pattern:'покупка в магазине', Priority:'1' });
  const contains = rule({ RuleID:'R-contains', MatchType:'Contains', Pattern:'магазин', Priority:'100' });
  const result = run(tx(), [contains, exact]); assert.deepEqual(result.matchedRuleIds, ['R-exact']);
});
test('RequiresReview TRUE is recognized after mapping', () => {
  const result = run(tx(), [rule({ RequiresReview:'TRUE' })]); assert.equal(result.status, 'REVIEW_REQUIRED'); assert.equal(result.reason, 'REQUIRES_REVIEW');
});
test('only Pending and Review drafts are eligible; Confirmed needs explicitApply', () => {
  assert.equal(run(tx({ Status:'Review' })).status, 'APPLIED');
  assert.equal(run(tx({ Status:'Confirmed' })).status, 'CONFIRMATION_REQUIRED');
  assert.equal(categorizeTransaction({ transaction:tx({ Status:'Confirmed' }), rules:[rule()], categories, explicitApply:true }).status, 'APPLIED');
});

test('Family rule remains protected after category rename: Expense must be Debit',()=>{
  const familyCategories=[
    {CategoryID:'family',Name:'Новое отображаемое имя',ParentCategoryID:null,Type:'Expense',IsActive:'TRUE'},
    {CategoryID:'family-sub',Name:'Поддержка',ParentCategoryID:'family',Type:'Expense',IsActive:'TRUE'},
  ];
  const familyRule=rule({CategoryID:'family',SubcategoryID:'family-sub',Direction:''});
  const result=run(tx({Direction:'Credit',Type:'Expense'}),[familyRule],familyCategories);
  assert.equal(result.status,'REVIEW_REQUIRED'); assert.equal(result.reason,'TYPE_DIRECTION_MISMATCH');
});

test('equal top rules with different assignments require review', () => {
  const first = rule({ RuleID:'R-A', CategoryID:'food', SubcategoryID:null, Priority:'80' });
  const second = rule({ RuleID:'R-B', CategoryID:'income', SubcategoryID:null, Priority:'80' });
  const result = run(tx(), [first, second]);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'AMBIGUOUS_TOP_RULES');
  assert.deepEqual(result.matchedRuleIds, ['R-A', 'R-B']);
});
test('invalid Direction on a matching rule is surfaced for review, not silently ignored', () => {
  const result = run(tx(), [rule({ Direction:'Sideways' })]);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'INVALID_MATCHING_RULE');
});
test('invalid Priority on a more precise rule blocks a less precise valid rule', () => {
  const invalidExact = rule({ RuleID:'R-exact-invalid', MatchType:'Exact', Pattern:'покупка в магазине', Priority:'101' });
  const validContains = rule({ RuleID:'R-contains-valid', MatchType:'Contains', Pattern:'магазин', Priority:'100' });
  const result = run(tx(), [validContains, invalidExact]);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'INVALID_MATCHING_RULE');
});
test('inactive category cannot be applied', () => {
  const inactive = categories.map((item) => item.CategoryID === 'food' ? {...item, IsActive:'FALSE'} : item);
  const result = run(tx(), [rule({ SubcategoryID:null })], inactive);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'INVALID_OR_INACTIVE_CATEGORY');
});
test('inactive subcategory cannot be applied', () => {
  const inactive = categories.map((item) => item.CategoryID === 'food-sub' ? {...item, IsActive:'FALSE'} : item);
  const result = run(tx(), [rule()], inactive);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'INVALID_OR_INACTIVE_SUBCATEGORY');
});
test('subcategory Type must match transaction Type', () => {
  const wrongType = categories.map((item) => item.CategoryID === 'food-sub' ? {...item, Type:'Income'} : item);
  const result = run(tx(), [rule()], wrongType);
  assert.equal(result.status, 'REVIEW_REQUIRED');
  assert.equal(result.reason, 'SUBCATEGORY_TYPE_MISMATCH');
});
test('rules with Field other than Description are not matched', () => {
  const result = run(tx(), [rule({ Field:'Merchant' })]);
  assert.equal(result.status, 'NO_MATCH');
});


test('same category with different top-rule subcategories is ambiguous', () => {
  const first = rule({RuleID:'R-SUB-A',CategoryID:'food',SubcategoryID:'food-sub',Priority:'80'});
  const second = rule({RuleID:'R-SUB-B',CategoryID:'food',SubcategoryID:null,Priority:'80'});
  const result = run(tx(),[first,second]);
  assert.equal(result.status,'REVIEW_REQUIRED');
  assert.equal(result.reason,'AMBIGUOUS_TOP_RULES');
  assert.deepEqual(result.matchedRuleIds,['R-SUB-A','R-SUB-B']);
});

test('Exact and Contains with equal Priority are ranked separately, not ambiguous', () => {
  const exact = rule({RuleID:'R-EXACT',MatchType:'Exact',Pattern:'покупка в магазине',CategoryID:'food',SubcategoryID:null,Priority:'80'});
  const contains = rule({RuleID:'R-CONTAINS',MatchType:'Contains',Pattern:'магазин',CategoryID:'income',SubcategoryID:null,Priority:'80'});
  const result = run(tx(),[contains,exact]);
  assert.equal(result.status,'APPLIED');
  assert.deepEqual(result.matchedRuleIds,['R-EXACT']);
  assert.equal(result.reason,'DIRECTION_AND_DESCRIPTION_MATCH');
});
