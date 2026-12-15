// Загрузка правил категорий из файла CSV: «текст из выписки; категория; отметка».
// Файл читается в браузере и никуда не отправляется. Категории из файла переводятся в категории таблицы
// по словарю OLD_NAMES; чего нет в таблице, создаётся при сохранении. Запись самих правил — js/rules.js.
import { isPattern, ruleKey, TRANSFER_RULE } from './rules.js';
import { cleanName, sameName } from './categories.js';

const text = (value) => (value == null ? '' : String(value));
const fold = (value) => cleanName(value).toLocaleLowerCase('ru').replace(/ё/g, 'е');

/**
 * Старое название (в нижнем регистре) -> категория таблицы: [название, тип]. Тип Transfer — «не доход и не расход».
 * Решения владельца от 15.12.2026: «Магазин» — любые покупки; кэшбек и вознаграждение — «Премия и бонусы»;
 * депозит — перевод между своими счетами; перевод близким — расход.
 */
export const OLD_NAMES = Object.freeze({
  'магазин': ['Личные покупки', 'Expense'], 'покупки': ['Личные покупки', 'Expense'],
  'кафе': ['Кафе', 'Expense'], 'кофе': ['Кафе', 'Expense'], 'десерт': ['Кафе', 'Expense'], 'доставка еды': ['Кафе', 'Expense'], 'рестораны': ['Кафе', 'Expense'],
  'продукты': ['Продукты', 'Expense'], 'вода': ['Продукты', 'Expense'],
  'одежда': ['Одежда', 'Expense'], 'аптека': ['Здоровье', 'Expense'], 'здоровье': ['Здоровье', 'Expense'],
  'транспорт': ['Транспорт', 'Expense'],
  'мобильная связь': ['Связь и подписки', 'Expense'], 'связь': ['Связь и подписки', 'Expense'],
  'разное': ['Прочее', 'Expense'], 'прочее': ['Прочее', 'Expense'],
  'досуг': ['Отдых и развлечения', 'Expense'], 'aviata': ['Путешествия', 'Expense'], 'путешествия': ['Путешествия', 'Expense'],
  'цветы': ['Подарки', 'Expense'], 'подарки': ['Подарки', 'Expense'], 'перевод близким': ['Поддержка семьи', 'Expense'],
  'кэшбек': ['Премия и бонусы', 'Income'], 'кешбэк': ['Премия и бонусы', 'Income'], 'кэшбэк': ['Премия и бонусы', 'Income'],
  'вознаграждение': ['Премия и бонусы', 'Income'], 'вознограждение': ['Премия и бонусы', 'Income'],
  'зарплата': ['Зарплата', 'Income'], 'депозит': ['', 'Transfer'],
});
/** Отметка в третьем столбце. Возвраты разбираются в «Требуют проверки», правило для них не нужно. */
const MARKS = Object.freeze({ 'перевод': 'Transfer', 'возврат': 'Skip' });

/** Байты файла -> текст: UTF-8, а если файл сохранён в Windows-1251 (так пишет Excel), — в ней. */
export function decodeFile(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1251').decode(data);
  }
}

/** Разбить строку CSV с кавычками. */
function splitLine(line, separator) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') { current += '"'; index += 1; } else if (char === '"') quoted = false; else current += char;
    } else if (char === '"') quoted = true;
    else if (char === separator) { cells.push(current); current = ''; } else current += char;
  }
  cells.push(current);
  return cells;
}

/** Текст файла -> [{ line, pattern, oldName, mark }]. Пустые строки и заголовок пропускаются. */
export function parseRuleFile(content) {
  const lines = text(content).split(/\r\n|\n|\r/);
  const sample = lines.find((line) => line.trim()) ?? '';
  const separator = sample.includes(';') ? ';' : sample.includes('\t') ? '\t' : ',';
  const rows = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const [pattern = '', oldName = '', mark = ''] = splitLine(line, separator).map((cell) => cleanName(cell));
    if (!rows.length && /^(категория|category)$/i.test(oldName)) continue;
    rows.push({ line: index + 1, pattern, oldName, mark });
  }
  return rows;
}

/** Куда положить старую категорию: { kind: 'Expense'|'Income'|'Transfer'|'Skip', name } — name пуст, если не знаем. */
export function guessTarget(oldName, mark, categories = []) {
  const byMark = MARKS[fold(mark)];
  if (byMark) return { kind: byMark, name: '' };
  const known = OLD_NAMES[fold(oldName)];
  if (known) return { kind: known[1], name: known[0] };
  const same = categories.find((row) => sameName(row.Name, oldName) && (row.Type === 'Expense' || row.Type === 'Income'));
  return same ? { kind: same.Type, name: text(same.Name) } : { kind: '', name: '' };
}

/**
 * Группы для окна проверки: одна группа — одна старая категория с отметкой.
 * Строка не попадает в правило, если текст короткий, такой текст уже был выше или правило уже есть в таблице.
 * @returns {Array<{ key, oldName, mark, target: { kind, name }, rows: Array<{ line, pattern, skip: string, lost: boolean }> }>}
 */
export function groupRuleFile(rows, { categories = [], rules = [] } = {}) {
  const groups = new Map();
  const seen = new Set();
  const existing = new Set(rules.map((rule) => ruleKey(rule)));
  for (const row of rows) {
    const key = `${fold(row.oldName)}|${fold(row.mark)}`;
    const group = groups.get(key) ?? { key, oldName: row.oldName || 'Без категории', mark: row.mark, target: guessTarget(row.oldName, row.mark, categories), rows: [] };
    groups.set(key, group);
    const short = !isPattern(row.pattern);
    const textKey = fold(row.pattern);
    const kindKeys = ['Expense', 'Income', 'Transfer', ''].map((type) => ruleKey({ pattern: row.pattern, type }));
    const skip = short ? 'короткий текст' : seen.has(textKey) ? 'повтор' : kindKeys.some((one) => existing.has(one)) ? 'правило уже есть' : '';
    if (!short) seen.add(textKey);
    // «?» вместо буквы: файл сохранили в кодировке без казахских букв, правило не найдёт операции с ними.
    group.rows.push({ line: row.line, pattern: row.pattern, skip, lost: row.pattern.includes('?') });
  }
  return [...groups.values()].sort((a, b) => b.rows.length - a.rows.length || a.oldName.localeCompare(b.oldName, 'ru'));
}

/** Сколько правил получится из выбранных групп. */
export const usableRows = (group) => group.rows.filter((row) => !row.skip);

/**
 * Изменения для saveRules. ids — название категории -> CategoryID (уже существующей или только что созданной).
 * Группа без выбора (kind '' или Skip) пропускается.
 */
export function ruleChanges(groups, ids) {
  const changes = [];
  for (const group of groups) {
    const { kind, name } = group.target;
    if (!['Expense', 'Income', 'Transfer'].includes(kind)) continue;
    const categoryId = kind === 'Transfer' ? TRANSFER_RULE : ids.get(fold(name));
    if (!categoryId) continue;
    for (const row of usableRows(group)) changes.push({ expected: null, next: { pattern: row.pattern, type: kind, categoryId, isOn: true, match: 'Contains' } });
  }
  return changes;
}

export const nameKey = fold;
