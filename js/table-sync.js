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

export function createTableSync({ auth, getAccessToken, fetchImpl, origin, readLocal, now = () => new Date() } = {}) {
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
    await getDrive().write(id);
    return { saved: true };
  }

  return Object.freeze({ run, save, isDriveGranted: driveGranted });
}
