// QUEUE-20 (W69): правила категорий при записи новой выписки. Запись самих правил — js/rules.js.
import { categorizeTransaction } from './categorization.js';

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

/** Поставить категории операциям новой выписки. Уже стоящая категория не меняется. -> TransactionID -> RuleID */
export function applyRules(transactions, { rules, categories }) {
  const applied = new Map();
  if (!rules.length) return applied;
  for (const tx of transactions) {
    if (tx.categoryId) continue;
    const result = categorizeTransaction({
      transaction: { TransactionID: tx.transactionId, Description: tx.description, Type: tx.type, Direction: tx.direction, Status: 'Pending' }, rules, categories,
    });
    if (result.status !== 'APPLIED') continue;
    tx.categoryId = result.categoryId;
    tx.subcategoryId = result.subcategoryId;
    applied.set(tx.transactionId, result.matchedRuleIds[0] ?? '');
  }
  return applied;
}
