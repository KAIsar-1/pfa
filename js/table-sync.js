// W33: какая таблица у этого аккаунта на этом сайте — сверка Google Диска (главный) и браузера (кэш).
//
// run() -> одно из:
//   { action: 'local' }                         таблица браузера совпадает с Диском или перенесена ранее;
//   { action: 'migrated' }                      на Диске записи не было, таблица браузера записана туда;
//   { action: 'adopt', id }                     в браузере пусто, на Диске есть: взять с Диска;
//   { action: 'conflict', driveId, localId }    на Диске и в браузере разные таблицы: спросить пользователя;
//   { action: 'none' }                          Диск прочитан, таблицы нет нигде (W34 может создать новую);
//   { action: 'local' | 'none-unknown', note }  Диск недоступен или доступ не выдан: работаем по браузеру,
//                                               ничего не создаём и не переносим.
// note: 'drive-off' (разрешение на Диск не выдано) | 'drive-error' (Диск не прочитан или не записан).
import { createDriveSettings } from './drive-settings.js';
import { createSheetsApi } from './sheets-api.js';

export const SHEETS_CREATE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
export const NEW_TABLE_TITLE = 'PFA — личные финансы';
export const CREATE_LOCK_NAME = 'pfa-create-table';

/** Ошибка создания таблицы. stage: 'create' (таблицы нет) | 'init' (таблица есть, листы не подготовлены). */
export class TableCreateError extends Error {
  constructor(stage, message, { spreadsheetId = null, driveSaved = false } = {}) {
    super(message);
    this.name = 'TableCreateError';
    this.stage = stage;
    this.spreadsheetId = spreadsheetId;
    this.driveSaved = driveSaved;
  }
}

export function createTableSync({
  auth, getAccessToken, fetchImpl, origin, readLocal, now = () => new Date(),
  locks = globalThis.navigator?.locks ?? null, createApi = createSheetsApi, storeLocal = () => false,
} = {}) {
  if (!auth || typeof auth.getState !== 'function') throw new TypeError('auth обязателен');
  if (typeof readLocal !== 'function') throw new TypeError('readLocal обязателен');
  let drive = null;
  const driveGranted = () => auth.getState().drive === true;
  const getDrive = () => {
    drive ??= createDriveSettings({ getAccessToken, fetchImpl, origin, now });
    return drive;
  };
  const localValue = () => {
    const value = readLocal();
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };

  async function run() {
    const localId = localValue();
    if (!driveGranted()) return { action: localId ? 'local' : 'none-unknown', note: 'drive-off' };
    let remote;
    try {
      remote = await getDrive().read();
    } catch (error) {
      return { action: localId ? 'local' : 'none-unknown', note: 'drive-error', error: error?.kind ?? 'unavailable' };
    }
    if (remote.spreadsheetId && localId) {
      return remote.spreadsheetId === localId ? { action: 'local' } : { action: 'conflict', driveId: remote.spreadsheetId, localId };
    }
    if (remote.spreadsheetId) return { action: 'adopt', id: remote.spreadsheetId };
    if (localId) {
      // Таблица браузера могла остаться от другого аккаунта: переносим только доступную этому аккаунту.
      if (!(await canOpen(localId))) return { action: 'local', note: 'not-migrated' };
      try {
        await getDrive().write(localId);
        return { action: 'migrated' };
      } catch (error) {
        return { action: 'local', note: 'drive-error', error: error?.kind ?? 'unavailable' };
      }
    }
    return { action: 'none' };
  }

  /** Записать выбранную таблицу на Диск. Без разрешения на Диск -> {saved:false}; ошибки Диска пробрасываются. */
  async function save(id) {
    if (!driveGranted()) return { saved: false };
    await getDrive().write(id, { repair: true }); // явный выбор пользователя может заменить повреждённый файл
    return { saved: true };
  }

  /** Есть ли у текущего аккаунта доступ к таблице (только чтение метаданных). Ошибка связи -> false. */
  async function canOpen(id) {
    const token = getAccessToken();
    if (!token) return false;
    try {
      const response = await fetchImpl(`${SHEETS_CREATE_URL}/${encodeURIComponent(id)}?fields=spreadsheetId`, {
        headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  }

  async function postCreate() {
    const token = getAccessToken();
    if (!token) throw new TableCreateError('create', 'Срок входа истёк: таблица не создана.');
    let response;
    try {
      response = await fetchImpl(`${SHEETS_CREATE_URL}?fields=spreadsheetId`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ properties: { title: NEW_TABLE_TITLE } }),
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch {
      // Ответ не получен: таблица могла создаться. Повтор создаст вторую пустую — это лучше, чем потерять данные.
      throw new TableCreateError('create', 'Нет связи с Google Таблицами: таблица не создана.');
    }
    if (!response?.ok) throw new TableCreateError('create', 'Google Таблицы не создали таблицу.');
    let id = null;
    try { id = (await response.json())?.spreadsheetId ?? null; } catch { id = null; }
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{25,128}$/.test(id)) throw new TableCreateError('create', 'Google Таблицы вернули неожиданный ответ.');
    return id;
  }

  /**
   * W34: создать новую таблицу со всеми листами — только если Диск прочитан и таблицы нет нигде.
   * Под блокировкой: вторая вкладка дождётся первой, прочитает Диск заново и возьмёт уже созданную.
   * Порядок: создать -> записать ID на Диск -> подготовить листы. ID записывается до подготовки,
   * чтобы сбой подготовки не привёл ко второй таблице.
   * -> { action: 'created', id, driveSaved } | результат run(), если таблица уже появилась (adopt, local, …)
   */
  async function createTable({ applicationVersion = '' } = {}) {
    const body = async () => {
      const again = await run();
      if (again.action !== 'none') return again;
      const id = await postCreate();
      // В браузер — сразу и под блокировкой: соседняя вкладка после неё увидит таблицу, даже если Диск не записался.
      try { storeLocal(id); } catch { /* не удалось: останется запись на Диске */ }
      let driveSaved = true;
      try { await getDrive().write(id); } catch { driveSaved = false; }
      try {
        const api = createApi({ spreadsheetId: id, getAccessToken, fetchImpl });
        const result = await api.initializeSheets({ confirmed: true, applicationVersion });
        if (result?.status !== 'READY') throw new Error('not ready');
      } catch {
        throw new TableCreateError('init', 'Таблица создана, но листы подготовлены не полностью.', { spreadsheetId: id, driveSaved });
      }
      return { action: 'created', id, driveSaved };
    };
    if (typeof locks?.request === 'function') return locks.request(CREATE_LOCK_NAME, { mode: 'exclusive' }, body);
    return body();
  }

  return Object.freeze({ run, save, createTable, isDriveGranted: driveGranted });
}
