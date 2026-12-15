// QUEUE-20 (W69): правила категорий при записи новой выписки. Запись самих правил — js/rules.js.
import { categorizeTransaction } from './categorization.js';
import { TRANSFER_RULE } from './rules.js';
import { REVIEWED } from './change-history.js';

const readValues = async (sheetsApi, name) => (await sheetsApi.readSheet(name)).rows.map((row) => row.values);
const BROKEN_SHEET = new Set(['INVALID_SHEET_VALUE', 'SCHEMA_MISMATCH']);

/** Правила и категории для импорта. Ошибка в самом листе импорт не останавливает: warning попадает в его итог. */
export async function loadImportRules(sheetsApi) {
  try {
    const rules = await readValues(sheetsApi, 'Rules');
    if (!rules.some((rule) => rule.IsActive === true)) return { rules: [], categories: [], warning: null };
    return { rules, categories: await readValues(sheetsApi, 'Categories'), warning: null };
  } catch (error) {
    if (!BROKEN_SHEET.has(error?.code)) throw error;
    const { sheetName, rowNumber } = error.details ?? {};
    const where = ['Rules', 'Categories'].includes(sheetName) && Number.isSafeInteger(rowNumber) ? ` (лист ${sheetName}, строка ${rowNumber})` : '';
    return { rules: [], categories: [], warning: `Правила категорий не применены: в таблице ошибка${where}.` };
  }
}

/**
 * Поставить категории операциям новой выписки. Уже стоящая категория не меняется. -> TransactionID -> RuleID
 * Правило расхода или дохода делает перевод из выписки расходом или доходом (банк называет переводом и оплату
 * человеку). Правило «перевод» (TRANSFER_RULE) делает операцию переводом без вопроса в «Требуют проверки».
 * Прежний вид таких операций — в applied.retyped (TransactionID -> Type), для истории изменений.
 */
export function applyRules(transactions, { rules, categories }) {
  const applied = new Map();
  applied.retyped = new Map();
  if (!rules.length) return applied;
  for (const tx of transactions) {
    if (tx.categoryId || !['Expense', 'Income', 'Transfer'].includes(tx.type)) continue;
    // Для правил перевод выглядит как расход или доход: так его найдут правила нужного направления.
    const type = tx.type === 'Transfer' ? (tx.direction === 'Debit' ? 'Expense' : 'Income') : tx.type;
    const transfer = { CategoryID: TRANSFER_RULE, Name: '', ParentCategoryID: null, Type: type, IsActive: true };
    const result = categorizeTransaction({
      transaction: { TransactionID: tx.transactionId, Description: tx.description, Type: type, Direction: tx.direction, Status: 'Pending' }, rules, categories: [...categories, transfer],
    });
    if (result.status !== 'APPLIED') continue;
    const before = tx.type;
    if (result.categoryId === TRANSFER_RULE) {
      tx.type = 'Transfer';
      tx.relationshipStatus = REVIEWED;
    } else {
      tx.type = type;
      tx.categoryId = result.categoryId;
      tx.subcategoryId = result.subcategoryId;
    }
    if (tx.type !== before) applied.retyped.set(tx.transactionId, before);
    applied.set(tx.transactionId, result.matchedRuleIds[0] ?? '');
  }
  return applied;
}
