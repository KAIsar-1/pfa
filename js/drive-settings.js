// W33: ID таблицы в скрытой папке приложения на Google Диске (appDataFolder, scope drive.appdata).
//
// Файл pfa-settings.json: {"version":1,"tables":{"<адрес сайта>":{"spreadsheetId","savedAt"}}}.
// Ключ — адрес сайта (origin): у стенда localhost и у сайта один CLIENT_ID и общая папка, поэтому
// без ключа стенд записал бы туда тестовую таблицу вместо рабочей.
// Папку видит только это приложение (по CLIENT_ID); в обычном Диске её нет.
//
// Модуль не пишет в консоль; токен берёт у getAccessToken() перед каждым запросом и никуда не копирует.
// Ошибки — DriveSettingsError с kind: 'auth' | 'denied' | 'rate-limit' | 'unavailable' | 'invalid'.
// Любая ошибка чтения означает «неизвестно, есть ли запись»: по ней ничего не создаётся и не переносится.

export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const SETTINGS_FILE_NAME = 'pfa-settings.json';
const ID_PATTERN = /^[A-Za-z0-9_-]{25,128}$/;
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;
const MAX_FILE_BYTES = 64 * 1024;

export class DriveSettingsError extends Error {
  constructor(kind, message, { status = null } = {}) {
    super(message);
    this.name = 'DriveSettingsError';
    this.kind = kind;
    this.status = status;
  }
}

const MESSAGES = {
  auth: 'Срок входа истёк: настройки на Диске не прочитаны.',
  denied: 'Нет доступа к папке приложения на Google Диске.',
  'rate-limit': 'Google Диск временно ограничил запросы.',
  unavailable: 'Google Диск сейчас недоступен.',
  invalid: 'Файл настроек на Диске повреждён.',
};
const fail = (kind, status = null) => new DriveSettingsError(kind, MESSAGES[kind], { status });

/** Разбор содержимого файла. Неверный формат -> DriveSettingsError('invalid'). */
export function parseSettings(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw fail('invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !value.tables || typeof value.tables !== 'object' || Array.isArray(value.tables)) {
    throw fail('invalid');
  }
  const tables = {};
  for (const [origin, entry] of Object.entries(value.tables)) {
    if (entry && typeof entry.spreadsheetId === 'string' && ID_PATTERN.test(entry.spreadsheetId)) {
      tables[origin] = { spreadsheetId: entry.spreadsheetId, savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : '' };
    }
  }
  return { version: 1, tables };
}

/**
 * @param {Object} deps
 * @param {() => string|null} deps.getAccessToken
 * @param {Function} deps.fetchImpl
 * @param {string} deps.origin       адрес сайта, ключ записи
 * @param {() => Date} [deps.now]
 */
export function createDriveSettings({ getAccessToken, fetchImpl, origin, now = () => new Date() } = {}) {
  if (typeof getAccessToken !== 'function') throw new TypeError('getAccessToken обязателен');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl обязателен');
  if (typeof origin !== 'string' || !/^https?:\/\/[^/\s]+$/.test(origin)) throw new TypeError('origin должен быть адресом сайта');

  async function call(url, init = {}) {
    const token = getAccessToken();
    if (!token) throw fail('auth');
    let response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      throw fail('unavailable');
    }
    if (response?.ok) return response;
    const status = Number(response?.status);
    if (status === 401) throw fail('auth', status);
    if (status === 429) throw fail('rate-limit', status);
    if (status === 403) {
      let reason = '';
      try { reason = (await response.json())?.error?.errors?.[0]?.reason ?? ''; } catch { /* тело не JSON */ }
      throw fail(/rateLimit|userRateLimit|dailyLimitExceeded|quotaExceeded/i.test(reason) ? 'rate-limit' : 'denied', status);
    }
    throw fail('unavailable', Number.isFinite(status) ? status : null);
  }

  /** Самый старый файл настроек (при гонке двух вкладок файлов может стать два) или null. */
  async function findFile() {
    const params = new URLSearchParams({
      spaces: 'appDataFolder',
      q: `name = '${SETTINGS_FILE_NAME}' and trashed = false`,
      fields: 'files(id)',
      orderBy: 'createdTime',
      pageSize: '10',
    });
    const response = await call(`${DRIVE_FILES_URL}?${params}`);
    let body;
    try { body = await response.json(); } catch { throw fail('unavailable'); }
    if (!body || !Array.isArray(body.files)) throw fail('unavailable');
    const first = body.files[0];
    if (!first) return null;
    if (typeof first.id !== 'string' || !FILE_ID_PATTERN.test(first.id)) throw fail('invalid');
    return first.id;
  }

  async function readFile(fileId) {
    const response = await call(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`);
    let text;
    try { text = await response.text(); } catch { throw fail('unavailable'); }
    if (typeof text !== 'string' || text.length > MAX_FILE_BYTES) throw fail('invalid');
    return parseSettings(text);
  }

  /**
   * Прочитать запись для этого сайта.
   * -> { spreadsheetId: string|null, fileId: string|null, settings }
   * Нет файла -> spreadsheetId null, fileId null (это успешное чтение: «записи точно нет»).
   */
  async function read() {
    const fileId = await findFile();
    if (!fileId) return { spreadsheetId: null, fileId: null, settings: { version: 1, tables: {} } };
    const settings = await readFile(fileId);
    return { spreadsheetId: settings.tables[origin]?.spreadsheetId ?? null, fileId, settings };
  }

  /**
   * Записать ID для этого сайта, сохранив записи других адресов. Повреждённый файл не перезаписывается,
   * кроме явного repair (пользователь сам выбрал таблицу): тогда файл заменяется новой записью.
   */
  async function write(spreadsheetId, { repair = false } = {}) {
    if (typeof spreadsheetId !== 'string' || !ID_PATTERN.test(spreadsheetId)) throw new TypeError('неверный ID таблицы');
    let current;
    try {
      current = await read();
    } catch (error) {
      if (!repair || error?.kind !== 'invalid') throw error;
      const fileId = await findFile();
      current = { spreadsheetId: null, fileId, settings: { version: 1, tables: {} } };
    }
    if (current.spreadsheetId === spreadsheetId) return { written: false, fileId: current.fileId };
    const settings = { version: 1, tables: { ...current.settings.tables, [origin]: { spreadsheetId, savedAt: now().toISOString() } } };
    const content = JSON.stringify(settings);
    if (current.fileId) {
      await call(`${DRIVE_UPLOAD_URL}/${encodeURIComponent(current.fileId)}?uploadType=media&fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: content,
      });
      return { written: true, fileId: current.fileId };
    }
    const boundary = `pfa-${Math.random().toString(36).slice(2)}`;
    const metadata = JSON.stringify({ name: SETTINGS_FILE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' });
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    const response = await call(`${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    let created = null;
    try { created = (await response.json())?.id ?? null; } catch { /* id не обязателен */ }
    return { written: true, fileId: typeof created === 'string' ? created : null };
  }

  return Object.freeze({ read, write, origin });
}
