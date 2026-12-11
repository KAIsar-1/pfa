// W32: вход переживает обновление и повторное открытие страницы до истечения токена.
//
// Хранится в localStorage этого браузера (решение владельца 11.12.2026):
//  - pfa.session: {v:1, token, expiresAt, drive} — токен доступа Google и его срок; после истечения
//    остаётся только отметка {v:1, expired:true}, чтобы показать «Продолжить», а не первый вход;
//  - pfa.account: адрес аккаунта Google — подсказка login_hint, чтобы «Продолжить» не спрашивало аккаунт.
// «Выйти» стирает обе записи. Refresh token нет и не бывает: модель без сервера.
// Модуль не делает сетевых запросов и не пишет в консоль; хранилище и окно внедряются для тестов.

export const SESSION_KEY = 'pfa.session';
export const ACCOUNT_KEY = 'pfa.account';
const EMAIL_PATTERN = /^[^\s@]{1,128}@[^\s@]{1,253}$/;

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function parseRecord(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  let value;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || value.v !== 1) return null;
  if (value.expired === true) return Object.freeze({ expired: true });
  if (typeof value.token !== 'string' || value.token === '' || !Number.isFinite(value.expiresAt)) return null;
  return Object.freeze({ token: value.token, expiresAt: value.expiresAt, drive: value.drive === true });
}

/**
 * Хранилище сессии для createAuth({ persist }).
 * load() -> {token, expiresAt, drive} | {expired:true} | null
 * save({token, expiresAt, drive}); markExpired(); clear(); loadHint(); saveHint(email);
 * subscribe(listener) — изменения из других вкладок (событие storage): listener(record|null).
 */
export function createSessionStore({ storage = defaultStorage(), windowRef = globalThis.window ?? null } = {}) {
  const read = (key) => { try { return storage?.getItem(key) ?? null; } catch { return null; } };
  const write = (key, value) => { try { storage?.setItem(key, value); return true; } catch { return false; } };
  const remove = (key) => { try { storage?.removeItem(key); } catch { /* хранилище недоступно */ } };

  return Object.freeze({
    load: () => parseRecord(read(SESSION_KEY)),
    save({ token, expiresAt, drive = false }) {
      return write(SESSION_KEY, JSON.stringify({ v: 1, token, expiresAt, drive: drive === true }));
    },
    /** Отметить истечение. С expectedToken — только если в хранилище всё ещё этот токен (не затереть соседнюю вкладку). */
    markExpired(expectedToken) {
      if (typeof expectedToken === 'string') {
        const current = parseRecord(read(SESSION_KEY));
        if (current && current.token !== undefined && current.token !== expectedToken) return false;
      }
      return write(SESSION_KEY, JSON.stringify({ v: 1, expired: true }));
    },
    clear() { remove(SESSION_KEY); remove(ACCOUNT_KEY); },
    loadHint() {
      const value = read(ACCOUNT_KEY);
      return typeof value === 'string' && EMAIL_PATTERN.test(value) ? value : null;
    },
    saveHint(email) {
      if (typeof email !== 'string' || !EMAIL_PATTERN.test(email)) return false;
      return write(ACCOUNT_KEY, email);
    },
    subscribe(listener) {
      if (typeof listener !== 'function' || typeof windowRef?.addEventListener !== 'function') return () => {};
      const onStorage = (event) => {
        if (event?.key !== SESSION_KEY && event?.key !== null) return; // null: хранилище очищено целиком
        try { listener(parseRecord(event.key === null ? null : event.newValue)); } catch { /* ошибка слушателя не ломает вкладку */ }
      };
      windowRef.addEventListener('storage', onStorage);
      return () => windowRef.removeEventListener?.('storage', onStorage);
    },
  });
}
