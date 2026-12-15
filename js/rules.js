// QUEUE-20 (W69, W70): правила категорий — лист Rules. Правило срабатывает один раз, при записи новой выписки;
// уже записанные операции не меняет. Само срабатывание — js/rule-import.js.
//
// Запись устроена как у лимитов (js/budgets.js): до записи сверяются прежние значения, событие ChangeLog пишется
// раньше строки, повтор с тем же operationId отличает свою прошлую попытку от чужой правки.
import { stableUuid } from './import-commit.js';
import { EDIT_REASON } from './change-history.js';
import { TransactionEditError, toEditError, withEditLock } from './transaction-edit.js';
import { normalizeDescription } from './normalizer.js';

export const PATTERN_MIN = 3;
export const PATTERN_MAX = 300;
const DIRECTIONS = Object.freeze({ Expense: 'Debit', Income: 'Credit' });
/** CategoryID правила «перевод — не доход и не расход». Такой категории в листе Categories нет. */
export const TRANSFER_RULE = 'TRANSFER';
export const RULE_TYPES = Object.freeze(['Expense', 'Income', 'Transfer', '']);
const MATCHES = ['Contains', 'Exact', 'StartsWith'];
const text = (value) => (value == null ? '' : String(value).trim());
const fail = (code, message) => { throw new TransactionEditError(code, message); };
const readRows = async (sheetsApi, name) => (await sheetsApi.readSheet(name)).rows;

/**
 * Строка листа -> { id, pattern, type, categoryId, isOn, match }.
 * type: 'Expense' | 'Income' | '' — оба | 'Transfer' — операция не доход и не расход (CategoryID = TRANSFER_RULE).
 */
export const toRule = (row) => ({
  id: text(row.RuleID), pattern: text(row.Pattern), categoryId: text(row.CategoryID), match: text(row.MatchType),
  type: text(row.CategoryID) === TRANSFER_RULE ? 'Transfer' : row.Direction === 'Credit' ? 'Income' : row.Direction === 'Debit' ? 'Expense' : '',
  isOn: row.IsActive === true && row.RequiresReview !== true, // правило «с проверкой» категорию не ставит
});
/** На один текст и направление — одно правило. */
export const ruleKey = (rule) => `${normalizeDescription(rule.pattern)}|${rule.type}`;
/** Достаточно ли в тексте букв и цифр: слишком короткий подошёл бы к чужим операциям. */
export const isPattern = (pattern) => {
  const size = normalizeDescription(pattern).length;
  return size >= PATTERN_MIN && text(pattern).length <= PATTERN_MAX;
};
/** Правила, которые приложение понимает; остальные строки только сосчитаны. */
export function readRules(rows) {
  const rules = [];
  const ids = new Set();
  for (const row of rows) {
    const rule = toRule(row);
    if (!rule.id || ids.has(rule.id) || !rule.pattern || !rule.categoryId || row.Field !== 'Description' || !MATCHES.includes(rule.match)) continue;
    ids.add(rule.id);
    rules.push(rule);
  }
  return { rules: rules.sort((a, b) => a.pattern.localeCompare(b.pattern, 'ru')), skipped: rows.length - rules.length };
}

const sameRule = (a, b) => ruleKey(a) === ruleKey(b) && a.pattern === b.pattern && (a.match || 'Contains') === (b.match || 'Contains') && a.categoryId === b.categoryId && a.isOn === b.isOn;
const describe = (rule) => (rule ? [rule.pattern, rule.type || 'любые', rule.categoryId, rule.isOn ? 'включено' : 'выключено'].join(' | ') : '');

/** raw — прежние ячейки строки: столбцы, которых на экране нет, сохраняются. */
function toRow(id, rule, at, raw = null) {
  const sameCategory = raw && text(raw.CategoryID) === rule.categoryId;
  return {
    Confidence: 1, CreatedBy: 'User', ...raw, RuleID: id, MatchType: rule.match || raw?.MatchType || 'Contains', Field: 'Description',
    Pattern: rule.pattern, Direction: DIRECTIONS[rule.type] ?? '', CategoryID: rule.categoryId, SubcategoryID: sameCategory ? raw.SubcategoryID ?? '' : '',
    // Из двух подходящих правил сильнее то, у которого текст длиннее: «MAGNUM CAFE» важнее «MAGNUM».
    Priority: Math.min(100, normalizeDescription(rule.pattern).length), RequiresReview: false, IsActive: rule.isOn, UpdatedAt: at, UpdatedBy: 'User',
  };
}

function checkRule(rule) {
  if (!isPattern(rule?.pattern)) fail('INVALID_INPUT', `В тексте правила должно быть от ${PATTERN_MIN} букв или цифр и не больше ${PATTERN_MAX} знаков.`);
  if (!RULE_TYPES.includes(rule.type)) fail('INVALID_INPUT', 'Не выбран вид операций.');
  if (!text(rule.categoryId)) fail('INVALID_INPUT', 'Не выбрана категория.');
  if ((rule.type === 'Transfer') !== (rule.categoryId === TRANSFER_RULE)) fail('INVALID_INPUT', 'Не выбрана категория.');
}

/**
 * Добавить, изменить или удалить правила.
 * @param {Array<{ id?: string, expected: Object|null, next: Object|null }>} options.changes  как в saveBudgets
 * @returns {Promise<{ changedAt, transactions: [], events, rules: Object[], changes: Object[] }>} rules — строки листа
 */
export const saveRules = async (options = {}) => withEditLock(options, saveUnlocked);

async function saveUnlocked({ sheetsApi, changes, operationId, now = new Date() }) {
  if (!sheetsApi) throw new TypeError('sheetsApi обязателен');
  if (typeof operationId !== 'string' || !operationId) fail('INVALID_INPUT', 'Не указано действие.');
  if (!Array.isArray(changes) || !changes.length) fail('INVALID_INPUT', 'Не указано правило.');
  for (const { id, expected, next } of changes) {
    if ((!expected && !next) || (expected && !text(id))) fail('INVALID_INPUT', 'Не указано правило.');
    if (next) checkRule(next);
  }
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  try {
    const sheet = await readRows(sheetsApi, 'Rules');
    const planned = new Map(sheet.map(({ values, rawValues }) => [text(values.RuleID), { ...toRule(values), raw: rawValues ?? values }]));
    const wanted = changes.filter(({ expected, next }) => next && next.type !== 'Transfer' && next.categoryId !== expected?.categoryId);
    if (wanted.length) {
      const categories = (await readRows(sheetsApi, 'Categories')).map((row) => row.values).filter((row) => row.IsActive === true);
      const fits = (next) => categories.some((row) => text(row.CategoryID) === next.categoryId && (!next.type || row.Type === next.type));
      if (!wanted.every(({ next }) => fits(next))) fail('CONFLICT', 'Такой категории в таблице нет. Обновите список.');
    }
    const log = new Set((await readRows(sheetsApi, 'ChangeLog')).map((row) => text(row.values.ChangeID)));
    const groupId = await stableUuid(`pfa-edit-group|${operationId}`);
    const events = [];
    const appended = [];
    const updated = [];
    const applied = [];
    for (const [index, { id, expected, next }] of changes.entries()) {
      const changeId = await stableUuid(`pfa-edit|${operationId}|rule|${index}`);
      const twin = next ? [...planned.values()].find((rule) => ruleKey(rule) === ruleKey(next) && rule.id !== text(id)) : null;
      let key = text(id);
      if (!expected) {
        const mine = key ? planned.get(key) : twin;
        if (mine && log.has(changeId) && sameRule(mine, next)) key = mine.id;
        else if (mine || twin) fail('EXISTS', 'Правило с таким текстом уже есть. Обновите список и измените его.');
        else {
          // Ключ зависит от текста: две вкладки не создадут одно правило дважды.
          if (!key) key = await stableUuid(`pfa-rule|${ruleKey(next)}`);
          if (planned.has(key)) key = await stableUuid(`pfa-rule|${operationId}|${index}`); // текст прежнего правила изменили
          appended.push(toRow(key, next, at));
        }
      } else {
        if (sheet.filter(({ values }) => text(values.RuleID) === key).length > 1) fail('CONFLICT', 'Правило встречается в листе Rules несколько раз. Проверьте лист.');
        const own = planned.get(key);
        const isDone = next ? Boolean(own) && sameRule(own, next) : !own;
        if (!isDone) {
          if (!own || !sameRule(own, expected)) fail('CONFLICT', 'Правило успели изменить в другом месте. Ничего не записано. Обновите список и повторите.');
          if (twin && ruleKey(next) !== ruleKey(expected)) fail('EXISTS', 'Правило с таким текстом уже есть. Обновите список и измените его.');
          updated.push({ key, expected: own.raw, next: next ? toRow(key, next, at, own.raw) : null });
        }
      }
      if (next) planned.set(key, { ...next, id: key }); else planned.delete(key);
      applied.push({ id: key, expected: expected ?? null, next: next ?? null });
      events.push({
        ChangeID: changeId, ChangeGroupID: groupId, EntityType: 'Rule', EntityID: key, TransactionID: '', Field: 'Rule', OldValue: describe(expected), NewValue: describe(next),
        ChangeType: !expected ? 'Create' : next ? 'Update' : 'Delete', ChangedAt: at, ChangedBy: 'User', Source: 'UI / UserAction', RelatedEntityType: '', RelatedEntityID: '', Reason: EDIT_REASON.MANUAL,
      });
    }
    if (appended.length || updated.length) {
      const missing = events.filter((event) => !log.has(event.ChangeID));
      if (missing.length) await sheetsApi.appendRowsBatch('ChangeLog', missing);
      if (updated.length) await sheetsApi.updateRuleRows(updated);
      if (appended.length) await sheetsApi.appendRowsBatch('Rules', appended);
    }
    return { changedAt: at, transactions: [], events, rules: (await readRows(sheetsApi, 'Rules')).map((row) => row.values), changes: applied };
  } catch (error) {
    throw toEditError(error);
  }
}

/**
 * «Создать правило» из карточки операции: добавить правило или поправить уже записанное с тем же текстом.
 * Если такое правило уже есть и включено, changes пустой.
 */
export const rememberRule = async (options = {}) => withEditLock(options, async ({ rule, ...rest }) => {
  checkRule(rule);
  const next = { ...rule, isOn: true };
  let rows;
  try { rows = await readRows(rest.sheetsApi, 'Rules'); } catch (error) { throw toEditError(error); }
  const own = rows.map(({ values }) => toRule(values)).find((entry) => entry.id && ruleKey(entry) === ruleKey(next));
  if (!own) return saveUnlocked({ ...rest, changes: [{ expected: null, next }] });
  const { id, ...expected } = own;
  if (expected.categoryId === next.categoryId && expected.isOn) return { transactions: [], events: [], changes: [] };
  return saveUnlocked({ ...rest, changes: [{ id, expected, next: { ...expected, categoryId: next.categoryId, isOn: true } }] });
});

/** Обратные изменения: чем отменить записанное. */
export const invertRules = (changes) => changes.map(({ id, expected, next }) => ({ id, expected: next, next: expected }));
