// W27: ID Google Таблицы задаётся на каждом устройстве, а не в коде сайта.
//
// Пользователь один раз вставляет ссылку на свою таблицу в разделе «Подключение».
// ID хранится только в localStorage этого браузера (ключ pfa.spreadsheetId):
//  - не попадает в репозиторий, на сайт, в адрес страницы и в логи;
//  - другой браузер или устройство спросит ссылку заново;
//  - очистка данных сайта в браузере стирает ID (таблица при этом не меняется).
// Значение SPREADSHEET_ID из локального js/config.js используется как запасное (для разработки),
// если это не заглушка REPLACE_WITH_….
import { CONFIG } from './config.js';

export const STORAGE_KEY = 'pfa.spreadsheetId';

// ID Google Таблицы: буквы, цифры, «-» и «_». У настоящих таблиц около 44 символов.
const ID_PATTERN = /^[A-Za-z0-9_-]{25,128}$/;
// Схема https:// можно не вставлять; регистр схемы и хоста не важен; ссылки Workspace /a/<домен>/ тоже подходят.
const URL_PATTERN = /^(?:https:\/\/)?docs\.google\.com\/(?:a\/[A-Za-z0-9.-]+\/)?spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i;

export const isPlaceholder = (value) => typeof value !== 'string' || !value.trim() || value.trim().startsWith('REPLACE_WITH_');

/** Ссылка на таблицу или сам ID -> ID; null, если это не похоже на Google Таблицу. */
export function parseSpreadsheetInput(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  if (!value) return null;
  const fromUrl = value.match(URL_PATTERN)?.[1];
  const id = fromUrl ?? value;
  return ID_PATTERN.test(id) ? id : null;
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; } // доступ может быть запрещён настройками браузера
}

/** Сохранённый на этом устройстве ID (или null). Испорченное значение не используется. */
export function readStoredSpreadsheetId(storage = defaultStorage()) {
  try {
    const value = storage?.getItem(STORAGE_KEY);
    return parseSpreadsheetInput(value ?? '') === value ? value : null;
  } catch {
    return null;
  }
}

/** Сохраняет ID на этом устройстве. Возвращает true, если удалось. */
export function storeSpreadsheetId(id, storage = defaultStorage()) {
  if (parseSpreadsheetInput(id) !== id) throw new TypeError('Это не ID Google Таблицы');
  try {
    storage.setItem(STORAGE_KEY, id);
    return storage.getItem(STORAGE_KEY) === id;
  } catch {
    return false;
  }
}

/** Убирает сохранённый на этом устройстве ID. Возвращает true, если его больше нет. */
export function clearStoredSpreadsheetId(storage = defaultStorage()) {
  try {
    storage.removeItem(STORAGE_KEY);
    return storage.getItem(STORAGE_KEY) === null;
  } catch {
    return false;
  }
}

// W34: одноразовая отметка «таблица только что создана» — чтобы после перезагрузки показать сообщение.
export const CREATED_KEY = 'pfa.tableCreated';

export function markTableCreated(id, storage = defaultStorage()) {
  try { storage.setItem(CREATED_KEY, id); return true; } catch { return false; }
}

/** Прочитать и сразу убрать отметку. true, если отметка была для этой таблицы. */
export function takeTableCreatedNotice(id, storage = defaultStorage()) {
  try {
    const value = storage?.getItem(CREATED_KEY) ?? null;
    if (value !== null) storage.removeItem(CREATED_KEY);
    return value !== null && value === id;
  } catch {
    return false;
  }
}

/** ID для работы: сохранённый на устройстве, иначе из локального config.js (если не заглушка), иначе ''. */
export function resolveSpreadsheetId({ storage = defaultStorage(), config = CONFIG } = {}) {
  const stored = readStoredSpreadsheetId(storage);
  if (stored) return stored;
  const configured = config?.SPREADSHEET_ID;
  return isPlaceholder(configured) ? '' : configured.trim();
}

/** Настройки приложения с ID таблицы этого устройства. */
export function resolveConfig({ storage = defaultStorage(), config = CONFIG } = {}) {
  return Object.freeze({ ...config, SPREADSHEET_ID: resolveSpreadsheetId({ storage, config }) });
}

/** Чего не хватает сайту для входа. ID таблицы сюда не входит: его задают после входа, на устройстве. */
export function missingSiteConfig(config = CONFIG) {
  return ['CLIENT_ID', 'PAGES_URL'].filter((key) => isPlaceholder(config?.[key]));
}
