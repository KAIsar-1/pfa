// Вход через Google Identity Services, token model (только access token, без refresh token).
//
// - Обязательный scope: spreadsheets. Дополнительно запрашиваются drive.appdata (ID таблицы в скрытой
//   папке приложения, W33) и userinfo.email (подсказка аккаунта для «Продолжить», W32); их можно не выдать.
// - W32: токен хранится через внедрённый persist (js/session-store.js, localStorage) до истечения срока,
//   поэтому обновление страницы не требует входа. Без persist токен живёт только в памяти.
//   Сам модуль к хранилищам, cookie, сети и консоли не обращается. Наружу токен отдаёт только
//   getAccessToken()/ensureToken(); состояние (getState, подписчики) и ошибки токена не содержат.
// - Все внешние зависимости внедряются (загрузка GIS, часы, таймеры), поэтому модуль
//   проверяется тестами без сети и браузера.
// - Client ID берётся из js/config.js (он не секретный). Client Secret не нужен и не используется.
//
// У token model нет refresh token: после истечения (обычно 1 час) новый токен
// запрашивается через signIn()/ensureToken(). Запрос нужно вызывать из действия
// пользователя (клик), иначе браузер заблокирует всплывающее окно Google (POPUP_BLOCKED).
import { CONFIG } from './config.js';

export const GOOGLE_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
export const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
export const REQUESTED_SCOPES = [GOOGLE_SHEETS_SCOPE, DRIVE_APPDATA_SCOPE, EMAIL_SCOPE].join(' ');
export const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

const PROMPTS = new Set(['', 'consent', 'select_account']);
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_EXPIRY_SKEW_MS = 60_000;
const REVOKE_TIMEOUT_MS = 5_000;
// Google выдаёт токены на ~1 час; всё, что дольше суток, считается ошибкой ответа.
export const MAX_TOKEN_LIFETIME_SEC = 24 * 60 * 60;

/** Ошибка входа. Сообщение и details никогда не содержат токен и ответ Google целиком. */
export class AuthError extends Error {
  constructor(code, message, { googleError = null } = {}) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.googleError = googleError;
  }
}

const safeGoogleError = (value) => (typeof value === 'string' && /^[a-z_]{1,64}$/.test(value) ? value : 'unknown');

function mapGoogleError(value) {
  const googleError = safeGoogleError(value);
  switch (googleError) {
    case 'access_denied':
      return new AuthError('ACCESS_DENIED', 'Доступ к Google Таблицам не предоставлен. Войдите снова и разрешите доступ.', { googleError });
    case 'immediate_failed':
    case 'interaction_required':
    case 'login_required':
    case 'consent_required':
      return new AuthError('INTERACTION_REQUIRED', 'Нужно подтвердить вход в окне Google.', { googleError });
    default:
      return new AuthError('TOKEN_ERROR', 'Google не выдал токен доступа. Повторите вход.', { googleError });
  }
}

const gisCache = new WeakMap();

/**
 * Подключает скрипт Google Identity Services и возвращает объект google.
 * Зависимости внедряются: documentRef, windowRef, таймеры.
 */
export function loadGoogleIdentityServices({
  documentRef = globalThis.document,
  windowRef = globalThis.window ?? globalThis,
  src = GIS_SCRIPT_URL,
  timeoutMs = 10_000,
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  if (windowRef?.google?.accounts?.oauth2) return Promise.resolve(windowRef.google);
  if (!documentRef || typeof documentRef.createElement !== 'function') {
    return Promise.reject(new AuthError('GIS_NOT_AVAILABLE', 'Вход через Google доступен только в браузере.'));
  }
  if (gisCache.has(documentRef)) return gisCache.get(documentRef);

  // settled: загрузка завершается ровно один раз. Поздний onload/onerror/таймер уже
  // завершённой загрузки игнорируется и не трогает кэш более новой попытки.
  let settled = false;
  const promise = new Promise((resolve, reject) => {
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
      if (error) {
        gisCache.delete(documentRef); // следующий вызов может попробовать снова
        reject(error);
      } else {
        resolve(value);
      }
    };
    const script = documentRef.createElement('script');
    script.src = src;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (windowRef?.google?.accounts?.oauth2) finish(null, windowRef.google);
      else finish(new AuthError('GIS_NOT_AVAILABLE', 'Скрипт Google загружен, но вход недоступен.'));
    };
    script.onerror = () => finish(new AuthError('GIS_LOAD_FAILED', 'Не удалось загрузить скрипт входа Google. Проверьте соединение.'));
    if (setTimeoutFn) {
      timer = setTimeoutFn(() => finish(new AuthError('GIS_LOAD_FAILED', 'Скрипт входа Google не загрузился вовремя.')), timeoutMs);
    }
    (documentRef.head ?? documentRef.documentElement).appendChild(script);
  });
  if (!settled) gisCache.set(documentRef, promise); // завершённая синхронно (ошибка) в кэш не попадает
  return promise;
}

/**
 * Создаёт экземпляр входа.
 *
 * @param {Object} [deps]
 * @param {string}   [deps.clientId]        по умолчанию CONFIG.CLIENT_ID
 * @param {Function} [deps.loadGis]         () => Promise<google>
 * @param {Function} [deps.now]             () => мс
 * @param {Function} [deps.setTimeoutFn]    / clearTimeoutFn — таймаут запроса токена
 * @param {number}   [deps.requestTimeoutMs]
 * @param {number}   [deps.expirySkewMs]    токен считается истёкшим за столько мс до срока
 */
export function createAuth({
  clientId = CONFIG.CLIENT_ID,
  loadGis = () => loadGoogleIdentityServices(),
  now = () => Date.now(),
  setTimeoutFn = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutFn = globalThis.clearTimeout?.bind(globalThis),
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  expirySkewMs = DEFAULT_EXPIRY_SKEW_MS,
  persist = null,
} = {}) {
  let token = null;        // в памяти; копия — только в persist (W32)
  let expiresAt = 0;
  let expired = false;     // токен был и истёк
  let drive = false;       // выдан ли drive.appdata
  let gis = null;
  let tokenClient = null;
  let pending = null;
  let lastEmitted = null;
  const listeners = new Set();

  const isValid = () => token !== null && now() < expiresAt - expirySkewMs;
  const persistCall = (method, ...args) => {
    try { return typeof persist?.[method] === 'function' ? persist[method](...args) : undefined; } catch { return undefined; }
  };

  function purgeIfExpired() {
    if (token !== null && !isValid()) {
      const old = token;
      token = null;
      expiresAt = 0;
      drive = false;
      expired = true;
      persistCall('markExpired', old);
      emit();
    }
  }

  /** Запись из хранилища -> состояние в памяти. true, если что-то изменилось. */
  function adopt(record) {
    const t = now();
    if (record && typeof record.token === 'string' && Number.isFinite(record.expiresAt) && Number.isFinite(t) &&
        t < record.expiresAt - expirySkewMs && record.expiresAt - t <= MAX_TOKEN_LIFETIME_SEC * 1_000) {
      if (token === record.token && expiresAt === record.expiresAt) return false;
      token = record.token;
      expiresAt = record.expiresAt;
      drive = record.drive === true;
      expired = false;
      return true;
    }
    if (token === null && expired === Boolean(record)) return false;
    token = null;
    expiresAt = 0;
    drive = false;
    expired = Boolean(record); // была сессия (истекла или отмечена истёкшей) -> «Продолжить»; null -> вышли
    return true;
  }

  function currentState() {
    let status = 'signed_out';
    if (pending) status = 'signing_in';
    else if (token !== null && isValid()) status = 'signed_in';
    else if (expired) status = 'expired';
    return Object.freeze({
      status,
      expiresAt: token !== null && isValid() ? expiresAt : null,
      scope: GOOGLE_SHEETS_SCOPE,
      drive: token !== null && isValid() && drive,
    });
  }

  function emit() {
    const state = currentState();
    if (lastEmitted && lastEmitted.status === state.status && lastEmitted.expiresAt === state.expiresAt && lastEmitted.drive === state.drive) return;
    lastEmitted = state;
    for (const listener of [...listeners]) {
      try { listener(state); } catch { /* ошибка подписчика не должна ломать вход и не логируется */ }
    }
  }

  function settleFailure(request, error) {
    if (pending !== request) return; // поздний или повторный ответ игнорируется
    if (request.timer !== null && clearTimeoutFn) clearTimeoutFn(request.timer);
    pending = null;
    emit();
    request.reject(error);
  }

  function handleResponse(response) {
    const request = pending;
    if (!request) return; // ответ без ожидающего запроса (после таймаута или выхода) отбрасывается
    if (!response || typeof response !== 'object') {
      settleFailure(request, new AuthError('TOKEN_ERROR', 'Google вернул пустой ответ.'));
      return;
    }
    if (response.error) {
      settleFailure(request, mapGoogleError(response.error));
      return;
    }
    const accessToken = response.access_token;
    const lifetimeSec = Number(response.expires_in);
    // Срок проверяется до сохранения токена: конечное значение, больше запаса expirySkewMs
    // (иначе токен был бы сразу просрочен) и не больше MAX_TOKEN_LIFETIME_SEC.
    // Infinity/NaN в expiresAt сделали бы токен бессрочным или неиспользуемым.
    const nextExpiresAt = now() + lifetimeSec * 1_000;
    if (
      typeof accessToken !== 'string' || accessToken === '' ||
      !Number.isFinite(lifetimeSec) || lifetimeSec * 1_000 <= expirySkewMs || lifetimeSec > MAX_TOKEN_LIFETIME_SEC ||
      !Number.isFinite(nextExpiresAt)
    ) {
      settleFailure(request, new AuthError('TOKEN_ERROR', 'Google вернул некорректный ответ без токена или срока действия.'));
      return;
    }
    let granted = false;
    try { granted = gis.accounts.oauth2.hasGrantedAllScopes(response, GOOGLE_SHEETS_SCOPE) === true; } catch { granted = false; }
    if (!granted) {
      // Токен без нужного разрешения не сохраняется; выданный доступ отзывается.
      try { gis.accounts.oauth2.revoke(accessToken, () => {}); } catch { /* best effort */ }
      settleFailure(request, new AuthError('SCOPE_NOT_GRANTED', 'Не выдано разрешение на Google Таблицы. Войдите снова и отметьте доступ к таблицам.'));
      return;
    }
    let driveGranted = false;
    try { driveGranted = gis.accounts.oauth2.hasGrantedAllScopes(response, DRIVE_APPDATA_SCOPE) === true; } catch { driveGranted = false; }
    if (request.timer !== null && clearTimeoutFn) clearTimeoutFn(request.timer);
    token = accessToken;
    expiresAt = nextExpiresAt;
    drive = driveGranted;
    expired = false;
    pending = null;
    persistCall('save', { token, expiresAt, drive });
    emit();
    request.resolve(currentState());
  }

  function handleClientError(error) {
    const request = pending;
    if (!request) return;
    const type = error && typeof error === 'object' ? error.type : undefined;
    if (type === 'popup_closed') {
      settleFailure(request, new AuthError('POPUP_CLOSED', 'Окно входа Google закрыто до завершения.', { googleError: 'popup_closed' }));
    } else if (type === 'popup_failed_to_open') {
      settleFailure(request, new AuthError('POPUP_BLOCKED', 'Браузер заблокировал окно входа Google. Разрешите всплывающие окна и нажмите «Войти» ещё раз.', { googleError: 'popup_failed_to_open' }));
    } else {
      settleFailure(request, new AuthError('TOKEN_ERROR', 'Не удалось выполнить вход через Google.', { googleError: safeGoogleError(type) }));
    }
  }

  async function startRequest(request, prompt) {
    if (!gis) {
      let loaded;
      try {
        loaded = await loadGis();
      } catch (error) {
        throw error instanceof AuthError ? error : new AuthError('GIS_LOAD_FAILED', 'Не удалось загрузить скрипт входа Google.');
      }
      if (typeof loaded?.accounts?.oauth2?.initTokenClient !== 'function') {
        throw new AuthError('GIS_NOT_AVAILABLE', 'Вход через Google недоступен.');
      }
      gis = loaded;
    }
    if (!tokenClient) {
      tokenClient = gis.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: REQUESTED_SCOPES,
        callback: handleResponse,
        error_callback: handleClientError,
      });
    }
    if (pending !== request) return; // уже отменён (таймаут или выход)
    const hint = persistCall('loadHint');
    tokenClient.requestAccessToken(typeof hint === 'string' && hint ? { prompt, login_hint: hint } : { prompt });
  }

  /** Запросить токен. Параллельные вызовы делят один запрос. Возвращает состояние без токена. */
  function signIn({ prompt = '' } = {}) {
    if (!PROMPTS.has(prompt)) throw new TypeError('prompt должен быть "", "consent" или "select_account"');
    if (pending) return pending.promise;
    if (typeof clientId !== 'string' || clientId.trim() === '') {
      return Promise.reject(new AuthError('CONFIG_MISSING', 'Не задан Client ID в js/config.js.'));
    }
    const request = { timer: null, resolve: null, reject: null, promise: null };
    request.promise = new Promise((resolve, reject) => { request.resolve = resolve; request.reject = reject; });
    pending = request;
    emit();
    if (setTimeoutFn) {
      request.timer = setTimeoutFn(() => {
        settleFailure(request, new AuthError('TIMEOUT', 'Вход через Google не завершился вовремя. Повторите попытку.'));
      }, requestTimeoutMs);
    }
    startRequest(request, prompt).catch((error) => settleFailure(request, error));
    return request.promise;
  }

  /** Токен для Authorization: Bearer или null. Просроченный токен из памяти удаляется. */
  function getAccessToken() {
    purgeIfExpired();
    return isValid() ? token : null;
  }

  /** Действующий токен; если его нет или он истёк, запрашивает новый (из действия пользователя). */
  async function ensureToken() {
    const existing = getAccessToken();
    if (existing) return existing;
    await signIn({ prompt: '' });
    return getAccessToken();
  }

  /** Выход: токен удаляется из памяти и отзывается в Google (по возможности). */
  async function signOut() {
    const old = token;
    token = null;
    expiresAt = 0;
    drive = false;
    expired = false;
    persistCall('clear'); // стирает токен и адрес аккаунта на устройстве; другие вкладки выйдут по событию storage
    if (pending) settleFailure(pending, new AuthError('CANCELLED', 'Вход отменён выходом из аккаунта.'));
    emit();
    if (old && !gis) {
      // токен восстановлен из хранилища, а скрипт Google ещё не загружен: загрузить ради отзыва
      try { const loaded = await loadGis(); if (loaded?.accounts?.oauth2) gis = loaded; } catch { /* отзыв по возможности */ }
    }
    if (!old || typeof gis?.accounts?.oauth2?.revoke !== 'function') return { revoked: false };
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (revoked) => {
        if (done) return;
        done = true;
        if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
        resolve({ revoked });
      };
      if (setTimeoutFn) timer = setTimeoutFn(() => finish(false), REVOKE_TIMEOUT_MS);
      try {
        gis.accounts.oauth2.revoke(old, (result) => finish(!(result && result.error)));
      } catch {
        finish(false);
      }
    });
  }

  /** Подписка на смену состояния. Слушатель получает {status, expiresAt, scope}, без токена. */
  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getState() {
    purgeIfExpired();
    return currentState();
  }

  /** Запомнить адрес аккаунта для «Продолжить» без выбора аккаунта. */
  function rememberAccount(email) {
    return persistCall('saveHint', email) === true;
  }

  // W32: восстановление после обновления страницы и синхронизация с другими вкладками этого браузера.
  if (persist) {
    const restored = persistCall('load') ?? null;
    adopt(restored);
    if (restored && token === null) persistCall('markExpired'); // истёкший токен на устройстве не держим
    persistCall('subscribe', (record) => {
      if (pending) return; // идёт свой вход: его ответ сам запишет сессию
      if (adopt(record)) emit();
    });
  }

  return Object.freeze({
    signIn,
    ensureToken,
    getAccessToken,
    getState,
    isSignedIn: () => getAccessToken() !== null,
    signOut,
    subscribe,
    rememberAccount,
    scope: GOOGLE_SHEETS_SCOPE,
  });
}
