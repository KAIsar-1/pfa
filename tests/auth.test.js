// Тесты js/auth.js: без сети, без браузера. Google Identity Services заменён моком.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  createAuth, loadGoogleIdentityServices, AuthError, GOOGLE_SHEETS_SCOPE, GIS_SCRIPT_URL, MAX_TOKEN_LIFETIME_SEC,
  REQUESTED_SCOPES, DRIVE_APPDATA_SCOPE, EMAIL_SCOPE,
} from '../js/auth.js';
import { createSessionStore, SESSION_KEY, ACCOUNT_KEY } from '../js/session-store.js';
import { CONFIG } from '../js/config.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SECRET = 'ya29.TEST-ACCESS-TOKEN-SHOULD-NEVER-LEAK';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Мок GIS: respond(cfg, request) возвращает ответ для callback, либо {client_error} для error_callback. */
function fakeGoogle({ respond, granted = true, revokeBehaviour = 'ok' } = {}) {
  const log = { inits: [], requests: [], revokes: [] };
  const google = {
    accounts: {
      oauth2: {
        initTokenClient(cfg) {
          log.inits.push(cfg);
          return {
            requestAccessToken(request) {
              log.requests.push(request);
              queueMicrotask(() => {
                const result = respond ? respond(cfg, request, log) : { access_token: SECRET, expires_in: 3600, scope: SCOPE };
                if (result === 'hang') return;
                if (result && result.client_error) cfg.error_callback(result.client_error);
                else cfg.callback(result);
              });
            },
          };
        },
        hasGrantedAllScopes: (response, ...scopes) => (typeof granted === 'function' ? granted(response, scopes) : granted),
        revoke(accessToken, done) {
          log.revokes.push(accessToken);
          if (revokeBehaviour === 'ok') done({});
          else if (revokeBehaviour === 'error') done({ error: 'invalid_token' });
          else if (revokeBehaviour === 'throw') throw new Error('revoke exploded');
          // 'hang': callback не вызывается
        },
      },
    },
  };
  return { google, log };
}

function setup(options = {}, authOptions = {}) {
  const clock = { t: 1_000_000 };
  const fake = fakeGoogle(options);
  const auth = createAuth({
    clientId: CLIENT_ID,
    loadGis: async () => fake.google,
    now: () => clock.t,
    setTimeoutFn: undefined,
    ...authOptions,
  });
  return { auth, clock, ...fake };
}

// ---------- конфигурация ----------

test('scope один и равен spreadsheets', () => {
  assert.equal(GOOGLE_SHEETS_SCOPE, SCOPE);
  assert.equal(createAuth({ clientId: CLIENT_ID }).scope, SCOPE);
});

test('Client ID по умолчанию берётся из js/config.js', async () => {
  const fake = fakeGoogle();
  const auth = createAuth({ loadGis: async () => fake.google, setTimeoutFn: undefined });
  if (String(CONFIG.CLIENT_ID).trim() === '') {
    await assert.rejects(auth.signIn(), (e) => e.code === 'CONFIG_MISSING');
  } else {
    await auth.signIn();
    assert.equal(fake.log.inits[0].client_id, CONFIG.CLIENT_ID);
  }
});

test('пустой Client ID: CONFIG_MISSING, Google не вызывается', async () => {
  for (const clientId of ['', '   ', undefined, null]) {
    const fake = fakeGoogle();
    let loaded = false;
    const auth = createAuth({ clientId: clientId ?? '', loadGis: async () => { loaded = true; return fake.google; }, setTimeoutFn: undefined });
    await assert.rejects(auth.signIn(), (e) => e instanceof AuthError && e.code === 'CONFIG_MISSING');
    assert.equal(loaded, false);
    assert.equal(auth.getState().status, 'signed_out');
  }
});

test('initTokenClient вызывается один раз с client_id, нужным scope и обработчиками', async () => {
  const { auth, log } = setup();
  await auth.signIn();
  await auth.signIn();
  assert.equal(log.inits.length, 1);
  assert.equal(log.inits[0].client_id, CLIENT_ID);
  assert.equal(log.inits[0].scope, REQUESTED_SCOPES);
  assert.deepEqual(REQUESTED_SCOPES.split(' '), [SCOPE, DRIVE_APPDATA_SCOPE, EMAIL_SCOPE]);
  assert.equal(typeof log.inits[0].callback, 'function');
  assert.equal(typeof log.inits[0].error_callback, 'function');
});

// ---------- успешный вход ----------

test('успешный вход: токен доступен через getAccessToken, состояние без токена', async () => {
  const { auth, clock } = setup();
  const state = await auth.signIn();
  assert.equal(state.status, 'signed_in');
   assert.equal(state.expiresAt, clock.t + 3600 * 1_000);
  assert.equal(state.scope, SCOPE);
  assert.equal(auth.getAccessToken(), SECRET);
  assert.equal(auth.isSignedIn(), true);
  assert.ok(!JSON.stringify(state).includes(SECRET));
  assert.ok(!JSON.stringify(auth.getState()).includes(SECRET));
  assert.ok(Object.isFrozen(state));
});

test('prompt передаётся в requestAccessToken; недопустимый prompt отклоняется', async () => {
  const { auth, log } = setup();
  await auth.signIn({ prompt: 'consent' });
  assert.deepEqual(log.requests[0], { prompt: 'consent' });
  assert.throws(() => auth.signIn({ prompt: 'none' }), TypeError);
});

test('параллельные signIn делят один запрос и один результат', async () => {
  const { auth, log } = setup();
  const [a, b] = await Promise.all([auth.signIn(), auth.signIn()]);
  assert.equal(log.requests.length, 1);
  assert.deepEqual(a, b);
});

// ---------- ошибки ----------

test('отказ пользователя (access_denied) -> ACCESS_DENIED, токена нет', async () => {
  const { auth } = setup({ respond: () => ({ error: 'access_denied', error_description: `x ${SECRET}` }) });
  await assert.rejects(auth.signIn(), (e) => e.code === 'ACCESS_DENIED' && e.googleError === 'access_denied');
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'signed_out');
});

test('окно закрыто и окно заблокировано различаются', async () => {
  const closed = setup({ respond: () => ({ client_error: { type: 'popup_closed' } }) });
  await assert.rejects(closed.auth.signIn(), (e) => e.code === 'POPUP_CLOSED');
  const blocked = setup({ respond: () => ({ client_error: { type: 'popup_failed_to_open' } }) });
  await assert.rejects(blocked.auth.signIn(), (e) => e.code === 'POPUP_BLOCKED' && /всплывающие/.test(e.message));
  const unknown = setup({ respond: () => ({ client_error: { type: 'something_else', message: SECRET } }) });
  await assert.rejects(unknown.auth.signIn(), (e) => e.code === 'TOKEN_ERROR');
});

test('interaction_required и прочие ошибки Google сопоставляются с кодами', async () => {
  const a = setup({ respond: () => ({ error: 'interaction_required' }) });
  await assert.rejects(a.auth.signIn(), (e) => e.code === 'INTERACTION_REQUIRED');
  const b = setup({ respond: () => ({ error: 'server_error' }) });
  await assert.rejects(b.auth.signIn(), (e) => e.code === 'TOKEN_ERROR' && e.googleError === 'server_error');
  const c = setup({ respond: () => ({ error: `weird ${SECRET}` }) });
  await assert.rejects(c.auth.signIn(), (e) => e.code === 'TOKEN_ERROR' && e.googleError === 'unknown');
});

test('scope не выдан: SCOPE_NOT_GRANTED, токен не сохраняется и отзывается', async () => {
  const { auth, log } = setup({ granted: false });
  await assert.rejects(auth.signIn(), (e) => e.code === 'SCOPE_NOT_GRANTED');
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'signed_out');
  assert.deepEqual(log.revokes, [SECRET]);
});

test('hasGrantedAllScopes: обязателен spreadsheets, drive.appdata проверяется отдельно', async () => {
  const seen = [];
  const { auth } = setup({ granted: (response, scopes) => { seen.push(scopes); return true; } });
  await auth.signIn();
  assert.deepEqual(seen, [[SCOPE], [DRIVE_APPDATA_SCOPE]]);
  assert.equal(auth.getState().drive, true);
});

test('W32: без drive.appdata вход проходит, drive = false', async () => {
  const { auth } = setup({ granted: (response, scopes) => scopes[0] === SCOPE });
  await auth.signIn();
  assert.equal(auth.getState().status, 'signed_in');
  assert.equal(auth.getState().drive, false);
});

test('некорректные ответы (нет токена, нет срока, срок <= 0, не объект) -> TOKEN_ERROR', async () => {
  const bad = [
    { expires_in: 3600 },
    { access_token: '', expires_in: 3600 },
    { access_token: SECRET },
    { access_token: SECRET, expires_in: 0 },
    { access_token: SECRET, expires_in: -5 },
    { access_token: SECRET, expires_in: 'abc' },
    null,
  ];
  for (const response of bad) {
    const { auth } = setup({ respond: () => response });
    await assert.rejects(auth.signIn(), (e) => e.code === 'TOKEN_ERROR', JSON.stringify(response));
    assert.equal(auth.getAccessToken(), null);
  }
});

test('expires_in строкой принимается', async () => {
  const { auth, clock } = setup({ respond: () => ({ access_token: SECRET, expires_in: '1800', scope: SCOPE }) });
  const state = await auth.signIn();
   assert.equal(state.expiresAt, clock.t + 1800 * 1_000);
});

test('ошибки загрузки GIS: GIS_LOAD_FAILED и GIS_NOT_AVAILABLE', async () => {
  const failing = createAuth({ clientId: CLIENT_ID, loadGis: async () => { throw new Error(`network ${SECRET}`); }, setTimeoutFn: undefined });
  await assert.rejects(failing.signIn(), (e) => e.code === 'GIS_LOAD_FAILED' && !e.message.includes(SECRET));
  const empty = createAuth({ clientId: CLIENT_ID, loadGis: async () => ({}), setTimeoutFn: undefined });
  await assert.rejects(empty.signIn(), (e) => e.code === 'GIS_NOT_AVAILABLE');
  assert.equal(failing.getState().status, 'signed_out');
});

test('после ошибки можно войти повторно', async () => {
  let attempt = 0;
  const { auth } = setup({ respond: () => (++attempt === 1 ? { error: 'access_denied' } : { access_token: SECRET, expires_in: 3600, scope: SCOPE }) });
  await assert.rejects(auth.signIn(), (e) => e.code === 'ACCESS_DENIED');
  await auth.signIn();
  assert.equal(auth.getAccessToken(), SECRET);
});

// ---------- срок действия ----------

test('токен считается истёкшим за 60 секунд до срока и удаляется из памяти', async () => {
  const { auth, clock } = setup();
  await auth.signIn();
   clock.t += 3600 * 1_000 - 61_000;
  assert.equal(auth.getAccessToken(), SECRET);
  clock.t += 2_000; // осталось меньше 60 с
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'expired');
  assert.equal(auth.isSignedIn(), false);
  clock.t -= 10_000; // даже при откате часов удалённый токен не возвращается
  assert.equal(auth.getAccessToken(), null);
});

test('ensureToken: действующий токен возвращается без запроса к Google', async () => {
  const { auth, log } = setup();
  await auth.signIn();
  assert.equal(await auth.ensureToken(), SECRET);
  assert.equal(log.requests.length, 1);
});

test('ensureToken: нет токена или он истёк -> новый запрос с prompt пустым', async () => {
  let n = 0;
  const { auth, clock, log } = setup({ respond: () => ({ access_token: `${SECRET}-${++n}`, expires_in: 3600, scope: SCOPE }) });
  assert.equal(await auth.ensureToken(), `${SECRET}-1`);
   clock.t += 3600 * 1_000;
  assert.equal(await auth.ensureToken(), `${SECRET}-2`);
  assert.deepEqual(log.requests, [{ prompt: '' }, { prompt: '' }]);
});

test('ensureToken: если вход не удался, ошибка пробрасывается', async () => {
  const { auth } = setup({ respond: () => ({ client_error: { type: 'popup_failed_to_open' } }) });
  await assert.rejects(auth.ensureToken(), (e) => e.code === 'POPUP_BLOCKED');
});

test('неудачное обновление после истечения оставляет состояние expired, а не signed_in', async () => {
  let n = 0;
  const { auth, clock } = setup({ respond: () => (++n === 1 ? { access_token: SECRET, expires_in: 3600, scope: SCOPE } : { error: 'access_denied' }) });
  await auth.signIn();
  clock.t += 3600 * 1_000;
  await assert.rejects(auth.ensureToken(), (e) => e.code === 'ACCESS_DENIED');
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'expired');
});

// ---------- таймаут ----------

test('запрос без ответа завершается TIMEOUT, поздний ответ игнорируется', async () => {
  const timers = [];
  let latest;
  const { auth } = setup(
    { respond: (cfg) => { latest = cfg.callback; return 'hang'; } },
     { setTimeoutFn: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; }, clearTimeoutFn: (id) => { timers[id].cleared = true; }, requestTimeoutMs: 5_000 },
  );
  const promise = auth.signIn();
  await tick();
   assert.equal(timers[0].ms, 5_000);
  timers[0].fn();
  await assert.rejects(promise, (e) => e.code === 'TIMEOUT');
  latest({ access_token: SECRET, expires_in: 3600, scope: SCOPE }); // поздний ответ
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'signed_out');
});

test('таймер запроса отменяется при успешном ответе', async () => {
  const timers = [];
  const { auth } = setup({}, { setTimeoutFn: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length - 1; }, clearTimeoutFn: (id) => { timers[id].cleared = true; } });
  await auth.signIn();
  assert.equal(timers[0].cleared, true);
});

// ---------- выход ----------

test('signOut: токен удаляется из памяти и отзывается в Google', async () => {
  const { auth, log } = setup();
  await auth.signIn();
  const result = await auth.signOut();
  assert.deepEqual(result, { revoked: true });
  assert.deepEqual(log.revokes, [SECRET]);
  assert.equal(auth.getAccessToken(), null);
  assert.equal(auth.getState().status, 'signed_out');
});

test('signOut без входа ничего не отзывает; повторный signOut безопасен', async () => {
  const { auth, log } = setup();
  assert.deepEqual(await auth.signOut(), { revoked: false });
  await auth.signIn();
  await auth.signOut();
  assert.deepEqual(await auth.signOut(), { revoked: false });
  assert.equal(log.revokes.length, 1);
});

test('signOut: сбой отзыва не оставляет токен в памяти', async () => {
  for (const revokeBehaviour of ['error', 'throw']) {
    const { auth } = setup({ revokeBehaviour });
    await auth.signIn();
    const result = await auth.signOut();
    assert.equal(result.revoked, false);
    assert.equal(auth.getAccessToken(), null);
  }
});

test('signOut: если Google не отвечает на revoke, завершается по таймеру', async () => {
  const timers = [];
  const { auth } = setup({ revokeBehaviour: 'hang' }, { setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; }, clearTimeoutFn: () => {} });
  const signIn = auth.signIn();
  await tick();
  await signIn;
  const out = auth.signOut();
  await tick();
  timers.at(-1).fn();
  assert.deepEqual(await out, { revoked: false });
  assert.equal(auth.getAccessToken(), null);
});

test('signOut во время входа отменяет запрос (CANCELLED), поздний ответ игнорируется', async () => {
  let callback;
  const { auth } = setup({ respond: (cfg) => { callback = cfg.callback; return 'hang'; } });
  const promise = auth.signIn();
  await tick();
  await auth.signOut();
  await assert.rejects(promise, (e) => e.code === 'CANCELLED');
  callback({ access_token: SECRET, expires_in: 3600, scope: SCOPE });
  assert.equal(auth.getAccessToken(), null);
});

// ---------- подписка ----------

test('подписчики получают смены состояния без токена; ошибка подписчика не ломает вход', async () => {
  const { auth, clock } = setup();
  const seen = [];
  const unsubscribe = auth.subscribe((state) => seen.push(state.status));
  auth.subscribe(() => { throw new Error('listener failed'); });
  await auth.signIn();
   clock.t += 3600 * 1_000;
  auth.getAccessToken();
  await auth.signIn();
  await auth.signOut();
  assert.deepEqual(seen, ['signing_in', 'signed_in', 'expired', 'signing_in', 'signed_in', 'signed_out']);
  unsubscribe();
  await auth.signIn();
  assert.equal(seen.length, 6);
  assert.throws(() => auth.subscribe('nope'), TypeError);
});

test('состояния подписчиков не содержат токен', async () => {
  const { auth } = setup();
  const states = [];
  auth.subscribe((s) => states.push(s));
  await auth.signIn();
  await auth.signOut();
  assert.ok(states.length > 0);
  assert.ok(!JSON.stringify(states).includes(SECRET));
});

// ---------- токен не утекает ----------

test('токен не попадает в ошибки, их сообщения, JSON и inspect, даже если ответ Google его содержит', async () => {
  const responses = [
    { error: 'access_denied', access_token: SECRET, error_description: SECRET },
    { access_token: SECRET, expires_in: 'abc' },
    { client_error: { type: 'popup_closed', message: SECRET, access_token: SECRET } },
  ];
  for (const response of responses) {
    const { auth } = setup({ respond: () => response });
    let caught;
    try { await auth.signIn(); } catch (error) { caught = error; }
    assert.ok(caught instanceof AuthError);
    const dump = [caught.message, caught.code, String(caught.googleError), JSON.stringify(caught), inspect(caught, { depth: 6 })].join('\n');
    assert.ok(!dump.includes(SECRET), dump);
  }
  const noScope = setup({ granted: false });
  await assert.rejects(noScope.auth.signIn(), (e) => !inspect(e, { depth: 6 }).includes(SECRET));
});

test('токен не попадает в публичный объект auth и в console', async () => {
  const logged = [];
  const originals = {};
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[method] = console[method];
    console[method] = (...args) => logged.push(args.map(String).join(' '));
  }
  try {
    const { auth } = setup({ respond: () => ({ error: 'access_denied' }) });
    await assert.rejects(auth.signIn());
    const ok = setup();
    await ok.auth.signIn();
    assert.ok(!inspect(ok.auth, { depth: 6, showHidden: true }).includes(SECRET));
    await ok.auth.signOut();
  } finally {
    Object.assign(console, originals);
  }
  assert.deepEqual(logged, []);
});

test('исходник auth.js не использует хранилища браузера, cookie, console и сеть напрямую', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../js/auth.js', import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  for (const forbidden of [/localStorage/, /sessionStorage/, /indexedDB/i, /document\.cookie/, /\bconsole\./, /\bfetch\s*\(/, /XMLHttpRequest/, /client_secret/i, /refresh_token/i]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
});

// ---------- загрузка скрипта GIS ----------

function fakeDocument() {
  const appended = [];
  const documentRef = {
    head: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({ tag }),
  };
  return { documentRef, appended };
}

test('loadGoogleIdentityServices: если google уже загружен, скрипт не добавляется', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = { google: { accounts: { oauth2: {} } } };
  assert.equal(await loadGoogleIdentityServices({ documentRef, windowRef }), windowRef.google);
  assert.equal(appended.length, 0);
});

test('loadGoogleIdentityServices: добавляет скрипт GIS и разрешается после onload', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  const promise = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, GIS_SCRIPT_URL);
  assert.equal(appended[0].async, true);
  windowRef.google = { accounts: { oauth2: {} } };
  appended[0].onload();
  assert.equal(await promise, windowRef.google);
});

test('loadGoogleIdentityServices: параллельные вызовы добавляют один скрипт', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  const a = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  const b = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 1);
  windowRef.google = { accounts: { oauth2: {} } };
  appended[0].onload();
  assert.equal(await a, await b);
});

test('loadGoogleIdentityServices: onerror, onload без google, таймаут и отсутствие document', async () => {
  const one = fakeDocument();
  const failed = loadGoogleIdentityServices({ documentRef: one.documentRef, windowRef: {}, setTimeoutFn: undefined });
  one.appended[0].onerror();
  await assert.rejects(failed, (e) => e.code === 'GIS_LOAD_FAILED');

  const two = fakeDocument();
  const empty = loadGoogleIdentityServices({ documentRef: two.documentRef, windowRef: {}, setTimeoutFn: undefined });
  two.appended[0].onload();
  await assert.rejects(empty, (e) => e.code === 'GIS_NOT_AVAILABLE');

  const three = fakeDocument();
  let fire;
  const slow = loadGoogleIdentityServices({ documentRef: three.documentRef, windowRef: {}, setTimeoutFn: (fn) => { fire = fn; return 1; }, clearTimeoutFn: () => {} });
  fire();
  await assert.rejects(slow, (e) => e.code === 'GIS_LOAD_FAILED');

  await assert.rejects(loadGoogleIdentityServices({ documentRef: undefined, windowRef: {} }), (e) => e.code === 'GIS_NOT_AVAILABLE');
});

test('после неудачной загрузки GIS можно попробовать снова', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  const first = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  appended[0].onerror();
  await assert.rejects(first);
  const second = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 2);
  windowRef.google = { accounts: { oauth2: {} } };
  appended[1].onload();
  assert.equal(await second, windowRef.google);
});

// ---------- A1: завершение загрузки GIS идемпотентно ----------

const GIS_STUB = () => ({ accounts: { oauth2: {} } });

test('A1: запоздалый onerror первой (уже отклонённой по таймеру) загрузки не удаляет кэш второй', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  let fire;
  const first = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: (fn) => { fire = fn; return 1; }, clearTimeoutFn: () => {} });
  fire();
  await assert.rejects(first, (e) => e.code === 'GIS_LOAD_FAILED');

  const second = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 2);

  appended[0].onerror(); // запоздалая ошибка первого скрипта
  const third = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 2, 'третий вызов не должен добавлять скрипт: вторая попытка ещё в кэше');
  assert.equal(third, second);

  windowRef.google = GIS_STUB();
  appended[1].onload();
  assert.equal(await second, windowRef.google);
});

test('A1: после успеха запоздалый таймер и onerror не сбрасывают кэш', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  let fire;
  const first = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: (fn) => { fire = fn; return 1; }, clearTimeoutFn: () => {} });
  windowRef.google = GIS_STUB();
  appended[0].onload();
  assert.equal(await first, windowRef.google);
  fire();                // таймер, который не успели отменить
  appended[0].onerror(); // повторное событие того же скрипта
  windowRef.google = undefined; // кэш должен отдать готовый результат, а не грузить заново
  const again = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 1);
  assert.equal(again, first);
});

test('A1: первый исход побеждает: onerror, затем onload не разрешает загрузку', async () => {
  const { documentRef, appended } = fakeDocument();
  const windowRef = {};
  const first = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  appended[0].onerror();
  windowRef.google = GIS_STUB();
  appended[0].onload(); // поздний onload того же скрипта
  await assert.rejects(first, (e) => e.code === 'GIS_LOAD_FAILED');
});

test('A1: ошибка, возникшая синхронно при добавлении скрипта, не остаётся в кэше', async () => {
  const appended = [];
  const documentRef = {
    head: { appendChild: (el) => { appended.push(el); if (appended.length === 1) el.onerror(); } },
    createElement: (tag) => ({ tag }),
  };
  const windowRef = {};
  await assert.rejects(loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined }), (e) => e.code === 'GIS_LOAD_FAILED');
  const second = loadGoogleIdentityServices({ documentRef, windowRef, setTimeoutFn: undefined });
  assert.equal(appended.length, 2, 'повторная попытка должна загрузить скрипт заново');
  windowRef.google = GIS_STUB();
  appended[1].onload();
  assert.equal(await second, windowRef.google);
});

// ---------- A2: срок действия токена проверяется до сохранения ----------

test('A2: недопустимый срок (Infinity, NaN, слишком большой, не больше запаса 60 с) -> TOKEN_ERROR, токен не сохраняется', async () => {
  const bad = [Infinity, -Infinity, NaN, 1e308, '1e308', MAX_TOKEN_LIFETIME_SEC + 1, 60, 59, 1];
  for (const expires_in of bad) {
    const { auth, log } = setup({ respond: () => ({ access_token: SECRET, expires_in, scope: SCOPE }) });
    await assert.rejects(auth.signIn(), (e) => e instanceof AuthError && e.code === 'TOKEN_ERROR' && !e.message.includes(SECRET), String(expires_in));
    assert.equal(auth.getAccessToken(), null, String(expires_in));
    assert.equal(auth.getState().status, 'signed_out', String(expires_in));
    assert.equal(auth.getState().expiresAt, null, String(expires_in));
    assert.equal(log.requests.length, 1);
  }
});

test('A2: границы срока: 61 с и ровно MAX принимаются, expiresAt конечен', async () => {
  for (const expires_in of [61, MAX_TOKEN_LIFETIME_SEC]) {
    const { auth, clock } = setup({ respond: () => ({ access_token: SECRET, expires_in, scope: SCOPE }) });
    const state = await auth.signIn();
    assert.equal(state.status, 'signed_in', String(expires_in));
    assert.equal(Number.isFinite(state.expiresAt), true);
     assert.equal(state.expiresAt, clock.t + expires_in * 1_000);
    assert.equal(auth.getAccessToken(), SECRET);
  }
});

test('A2: нечисловое или бесконечное время часов не даёт сохранить токен', async () => {
  for (const t of [NaN, Infinity]) {
    const { auth, clock } = setup();
    clock.t = t;
    await assert.rejects(auth.signIn(), (e) => e.code === 'TOKEN_ERROR', String(t));
    assert.equal(auth.getAccessToken(), null);
    assert.equal(auth.getState().status, 'signed_out');
  }
});

test('A2: после отклонённого срока можно войти повторно', async () => {
  let n = 0;
  const { auth } = setup({ respond: () => ({ access_token: SECRET, expires_in: ++n === 1 ? Infinity : 3600, scope: SCOPE }) });
  await assert.rejects(auth.signIn(), (e) => e.code === 'TOKEN_ERROR');
  const state = await auth.signIn();
  assert.equal(state.status, 'signed_in');
  assert.equal(auth.getAccessToken(), SECRET);
});

// ---------- W32: сессия на устройстве ----------

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}
function fakeWindow() {
  const handlers = new Set();
  return {
    addEventListener: (type, fn) => { if (type === 'storage') handlers.add(fn); },
    removeEventListener: (type, fn) => handlers.delete(fn),
    fire: (event) => { for (const fn of handlers) fn(event); },
    handlers,
  };
}
function persisted(storageOverrides = {}) {
  const storage = memoryStorage(storageOverrides);
  const win = fakeWindow();
  return { storage, win, persist: createSessionStore({ storage, windowRef: win }) };
}

test('W32: после входа токен, срок и drive сохраняются; новый экземпляр входит без запроса к Google', async () => {
  const { storage, win, persist } = persisted();
  const first = setup({}, { persist });
  await first.auth.signIn();
  const record = JSON.parse(storage.map.get(SESSION_KEY));
  assert.equal(record.token, SECRET);
  assert.equal(record.drive, true);
  const second = setup({}, { persist: createSessionStore({ storage, windowRef: win }), now: () => 1_000_000 + 10 * 60_000 });
  assert.equal(second.auth.getState().status, 'signed_in');
  assert.equal(second.auth.getAccessToken(), SECRET);
  assert.equal(second.log.inits.length, 0);
});

test('W32: истёкший токен при загрузке не используется: expired, токен стёрт, остаётся отметка', () => {
  const { storage, persist } = persisted({ [SESSION_KEY]: JSON.stringify({ v: 1, token: SECRET, expiresAt: 1_000_000 + 30_000, drive: true }) });
  const { auth } = setup({}, { persist });
  assert.equal(auth.getState().status, 'expired');
  assert.equal(auth.getAccessToken(), null);
  assert.ok(!storage.map.get(SESSION_KEY).includes(SECRET));
  assert.deepEqual(JSON.parse(storage.map.get(SESSION_KEY)), { v: 1, expired: true });
});

test('W32: срок истёк во время работы -> токен стёрт из хранилища, состояние expired', async () => {
  const { storage, persist } = persisted();
  const clock = { t: 1_000_000 };
  const { auth } = setup({}, { persist, now: () => clock.t });
  await auth.signIn();
  clock.t += 3_600_000;
  assert.equal(auth.getState().status, 'expired');
  assert.ok(!storage.map.get(SESSION_KEY).includes(SECRET));
});

test('W32: испорченная или чужая запись игнорируется', () => {
  for (const raw of ['{', '[]', JSON.stringify({ v: 2, token: 'x', expiresAt: 9e15 }), JSON.stringify({ v: 1, token: '', expiresAt: 9e15 }),
    JSON.stringify({ v: 1, token: 'x', expiresAt: 'soon' })]) {
    const { persist } = persisted({ [SESSION_KEY]: raw });
    assert.equal(setup({}, { persist }).auth.getState().status, 'signed_out', raw);
  }
  const tooLong = persisted({ [SESSION_KEY]: JSON.stringify({ v: 1, token: SECRET, expiresAt: 1_000_000 + (MAX_TOKEN_LIFETIME_SEC + 60) * 1_000 }) });
  assert.equal(setup({}, { persist: tooLong.persist }).auth.getAccessToken(), null);
});

test('W32: «Продолжить» передаёт login_hint сохранённого аккаунта; без адреса — только prompt', async () => {
  const { persist } = persisted();
  const { auth, log } = setup({}, { persist });
  await auth.signIn();
  assert.deepEqual(log.requests[0], { prompt: '' });
  assert.equal(auth.rememberAccount('owner@example.com'), true);
  assert.equal(auth.rememberAccount('not an email'), false);
  await auth.signOut();
  assert.equal(persist.loadHint(), null, 'выход стирает адрес');
  auth.rememberAccount('owner@example.com');
  await auth.signIn();
  assert.deepEqual(log.requests[1], { prompt: '', login_hint: 'owner@example.com' });
});

test('W32: «Выйти» стирает токен и адрес на устройстве и отзывает токен, даже восстановленный без загрузки GIS', async () => {
  const { storage, persist } = persisted({
    [SESSION_KEY]: JSON.stringify({ v: 1, token: SECRET, expiresAt: 1_000_000 + 3_000_000, drive: false }),
    [ACCOUNT_KEY]: 'owner@example.com',
  });
  const { auth, log } = setup({}, { persist });
  assert.equal(auth.getState().status, 'signed_in');
  const result = await auth.signOut();
  assert.deepEqual(result, { revoked: true });
  assert.deepEqual(log.revokes, [SECRET]);
  assert.equal(storage.map.has(SESSION_KEY), false);
  assert.equal(storage.map.has(ACCOUNT_KEY), false);
  assert.equal(auth.getState().status, 'signed_out');
});

test('W32: выход в другой вкладке выводит и эту; вход в другой вкладке подхватывается', async () => {
  const { storage, win, persist } = persisted();
  const { auth } = setup({}, { persist });
  const states = [];
  auth.subscribe((state) => states.push(state.status));
  await auth.signIn();
  win.fire({ key: SESSION_KEY, newValue: null });
  assert.equal(auth.getState().status, 'signed_out');
  win.fire({ key: SESSION_KEY, newValue: JSON.stringify({ v: 1, token: 'other-tab-token', expiresAt: 1_000_000 + 3_000_000, drive: true }) });
  assert.equal(auth.getAccessToken(), 'other-tab-token');
  assert.equal(auth.getState().drive, true);
  win.fire({ key: 'unrelated', newValue: 'x' });
  win.fire({ key: SESSION_KEY, newValue: JSON.stringify({ v: 1, expired: true }) });
  assert.equal(auth.getState().status, 'expired');
  win.fire({ key: null, newValue: null }); // хранилище очищено целиком
  assert.equal(auth.getState().status, 'signed_out');
  assert.deepEqual(states, ['signing_in', 'signed_in', 'signed_out', 'signed_in', 'expired', 'signed_out']);
});

test('W32: недоступное хранилище не ломает вход', async () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const { auth } = setup({}, { persist: createSessionStore({ storage: broken, windowRef: null }) });
  await auth.signIn();
  assert.equal(auth.getState().status, 'signed_in');
  await auth.signOut();
  assert.equal(auth.getState().status, 'signed_out');
});

test('W32: session-store не делает сетевых запросов и не пишет в консоль', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../js/session-store.js', import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  for (const forbidden of [/\bconsole\./, /\bfetch\s*\(/, /XMLHttpRequest/, /sessionStorage/, /document\.cookie/]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
});
