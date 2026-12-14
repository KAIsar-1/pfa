// QUEUE-16 (W42): категории операций в листе Categories. Стартовый список записывается только по кнопке.
import { stableUuid } from './import-commit.js';

export const CATEGORY_NAME_LIMIT = 40;
export const STARTER_CATEGORIES = Object.freeze([
  ['food', 'Продукты', 'Expense'], ['home', 'Жильё', 'Expense'], ['transport', 'Транспорт', 'Expense'], ['cafe', 'Кафе', 'Expense'],
  ['clothes', 'Одежда', 'Expense'], ['health', 'Здоровье', 'Expense'], ['subscriptions', 'Связь и подписки', 'Expense'], ['other', 'Прочее', 'Expense'],
  ['salary', 'Зарплата', 'Income'], ['other-income', 'Прочие доходы', 'Income'],
].map(([id, name, type]) => Object.freeze({ CategoryID: id, Name: name, ParentCategoryID: '', Type: type, IsActive: true })));

const text = (value) => (value == null ? '' : String(value));
export const cleanName = (value) => text(value).normalize('NFKC').replace(/\s+/g, ' ').trim();
export const sameName = (a, b) => cleanName(a).toLocaleLowerCase('ru') === cleanName(b).toLocaleLowerCase('ru');

export class CategoryError extends Error {
  constructor(code, message) { super(message); this.name = 'CategoryError'; this.code = code; }
}

const readRows = async (sheetsApi) => (await sheetsApi.readSheet('Categories')).rows.map((row) => row.values);

/** Записать стартовый список, если лист пуст. Возвращает все категории листа. */
export async function seedCategories(sheetsApi) {
  const current = await readRows(sheetsApi);
  if (current.length) return current;
  try {
    await sheetsApi.appendRowsBatch('Categories', STARTER_CATEGORIES.map((row) => ({ ...row })));
  } catch (error) {
    if (error?.code !== 'DUPLICATE_KEY') throw error; // соседняя вкладка записала список раньше
  }
  return readRows(sheetsApi);
}

/** Создать категорию. Такая же по названию и типу — вернуть её; того же названия другого типа — отказ. */
export async function createCategory(sheetsApi, { name, type } = {}) {
  const clean = cleanName(name);
  if (!clean) throw new CategoryError('INVALID_INPUT', 'Введите название категории.');
  if (clean.length > CATEGORY_NAME_LIMIT) throw new CategoryError('INVALID_INPUT', `Название длиннее ${CATEGORY_NAME_LIMIT} знаков.`);
  if (type !== 'Expense' && type !== 'Income') throw new CategoryError('INVALID_INPUT', 'Категория есть только у расходов и доходов.');
  const find = (rows) => {
    const same = rows.filter((row) => sameName(row.Name, clean));
    const own = same.find((row) => row.Type === type);
    if (own && own.IsActive !== true) throw new CategoryError('INACTIVE', `«${clean}» есть в таблице, но отключена (IsActive).`);
    if (!own && same.length) throw new CategoryError('OTHER_TYPE', `«${clean}» уже есть среди ${type === 'Expense' ? 'доходов' : 'расходов'}.`);
    return own ?? null;
  };
  const rows = await readRows(sheetsApi);
  const existing = find(rows);
  if (existing) return { category: existing, categories: rows };
  // Ключ зависит от названия: две вкладки, создающие одно и то же, не запишут две строки.
  let id = await stableUuid(`pfa-category|${type}|${clean.toLocaleLowerCase('ru')}`);
  if (rows.some((row) => text(row.CategoryID) === id)) id = globalThis.crypto.randomUUID(); // ту категорию переименовали
  try {
    await sheetsApi.appendRowsBatch('Categories', [{ CategoryID: id, Name: clean, ParentCategoryID: '', Type: type, IsActive: true }]);
  } catch (error) {
    if (error?.code !== 'DUPLICATE_KEY') throw error;
  }
  const after = await readRows(sheetsApi);
  const category = find(after);
  if (!category) throw new CategoryError('CONFLICT', 'Категория не найдена после записи. Обновите список.');
  return { category, categories: after };
}
