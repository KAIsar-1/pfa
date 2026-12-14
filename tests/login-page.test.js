// Тесты карточки подключения: модель состояний (тексты из макета пары А) и DOM-слой на моках.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthError } from '../js/auth.js';
import { ACTION, buildLoginView, cardForError, mountLoginPage } from '../ui/login-page.js';
import { ICON_NAMES } from '../ui/icons.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';

const OK_CONFIG = { CLIENT_ID: 'c.apps.googleusercontent.com', SPREADSHEET_ID: 's', PAGES_URL: 'https://u.github.io' };
const err = (code, message = 'm') => new AuthError(code, message);

function fakeAuth(status = 'signed_out') {
  let state = { status, expiresAt: null, scope: 'scope' };
  const listeners = new Set();
  const calls = { signIn: 0 };
  let nextSignIn = () => Promise.resolve(state);
  return {
    calls, listeners,
    getState: () => state,
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn() { calls.signIn += 1; return nextSignIn(); },
    setSignIn(fn) { nextSignIn = fn; },
    emit(next) { state = { ...state, status: next }; for (const l of [...listeners]) l(state); },
  };
}
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

const setup = (over = {}) => {
  const auth = over.auth ?? fakeAuth();
  const root = new FakeEl('div');
  const gis = deferred();
  let loads = 0;
  const page = mountLoginPage({
    root, auth, config: over.config ?? OK_CONFIG, relogin: over.relogin ?? false, documentRef: fakeDocument(),
    loadGis: () => { loads += 1; return over.loadGis ? over.loadGis(loads) : gis.promise; },
  });
  const card = root.children[0];
  const buttons = () => { const box = card.find((n) => hasClass(n, 'btns')); return box ? box.children : []; };
  return { auth, root, gis, page, card, buttons, tag: () => card.find((n) => hasClass(n, 'tag')).textContent, loads: () => loads };
};

// ---------- модель ----------

test('тексты состояний соответствуют макету', () => {
  const ready = { gis: 'ready' };
  assert.deepEqual(
    (({ tag, title, text }) => ({ tag, title, text }))(buildLoginView(ready)),
    { tag: 'Не подключён', title: 'Google не подключён', text: 'Чтобы работать с таблицей, войдите в аккаунт Google.' },
  );
  const signing = buildLoginView({ ...ready, status: 'signing_in' });
  assert.equal(signing.title, 'Ожидаем Google');
  assert.deepEqual(signing.buttons, []);
  const relogin = buildLoginView({ ...ready, relogin: true });
  assert.equal(relogin.title, 'Продолжите работу');
  assert.equal(relogin.buttons[0].label, 'Продолжить');
});

test('коды ошибок -> карточки макета', () => {
  const titleOf = (e) => buildLoginView({ gis: 'ready', error: e }).title;
  assert.equal(titleOf(err('ACCESS_DENIED')), 'Доступ не предоставлен');
  assert.equal(titleOf(err('SCOPE_NOT_GRANTED')), 'Доступ не предоставлен');
  assert.equal(titleOf(err('POPUP_CLOSED')), 'Доступ не предоставлен');
  assert.equal(titleOf(err('POPUP_BLOCKED')), 'Браузер заблокировал окно входа');
  assert.equal(titleOf(err('GIS_LOAD_FAILED')), 'Нет связи с интернетом');
  assert.equal(titleOf(err('TIMEOUT')), 'Google сейчас недоступен');
  assert.equal(titleOf(err('TOKEN_ERROR')), 'Google сейчас недоступен');
  assert.equal(titleOf(new Error('ya29.SECRET')), 'Google сейчас недоступен');
  assert.equal(titleOf(err('CANCELLED')), 'Google не подключён'); // отмена выходом: карточка без ошибки
  assert.equal(cardForError(null), null);
});

test('тексты ошибок не содержат сообщений сторонних ошибок', () => {
  const view = buildLoginView({ gis: 'ready', error: new Error('ya29.SECRET-TOKEN') });
  assert.doesNotMatch(JSON.stringify(view), /ya29|SECRET/);
});

test('кнопки ошибок: блокировка окна — «Повторить вход», сеть — «Повторить»', () => {
  assert.equal(buildLoginView({ gis: 'ready', error: err('POPUP_BLOCKED') }).buttons[0].label, 'Повторить вход');
  const net = buildLoginView({ gis: 'ready', error: err('GIS_LOAD_FAILED') }).buttons[0];
  assert.deepEqual([net.label, net.action], ['Повторить', ACTION.SIGN_IN]);
});

test('незаполненные настройки блокируют вход', () => {
  const v = buildLoginView({ gis: 'ready', missing: ['CLIENT_ID'] });
  assert.equal(v.tone, 'wn');
  assert.match(v.text, /CLIENT_ID/);
  assert.deepEqual([v.buttons[0].disabled, v.buttons[0].action], [true, ACTION.NONE]);
});

test('скрипт Google: загрузка — кнопка неактивна; сбой — «Повторить» перезагружает скрипт', () => {
  const loading = buildLoginView({ gis: 'loading' }).buttons[0];
  assert.deepEqual([loading.label, loading.disabled, loading.action], ['Загрузка Google…', true, ACTION.NONE]);
  const failed = buildLoginView({ gis: 'failed', gisError: err('GIS_LOAD_FAILED') });
  assert.equal(failed.title, 'Нет связи с интернетом');
  assert.equal(failed.buttons[0].action, ACTION.RETRY_GIS);
});

test('все иконки карточек существуют', () => {
  const names = new Set(ICON_NAMES);
  for (const code of ['ACCESS_DENIED', 'POPUP_BLOCKED', 'GIS_LOAD_FAILED', 'TIMEOUT', 'CONFIG_MISSING']) {
    assert.ok(names.has(buildLoginView({ gis: 'ready', error: err(code) }).icon), code);
  }
  for (const v of [buildLoginView({ gis: 'ready' }), buildLoginView({ gis: 'ready', relogin: true }), buildLoginView({ status: 'signing_in' })]) {
    assert.ok(names.has(v.icon));
  }
});

// ---------- DOM ----------

test('кнопка неактивна, пока не загружен скрипт Google; клик до этого не запускает вход', async () => {
  const t = setup();
  assert.equal(t.buttons()[0].disabled, true);
  t.buttons()[0].click();
  assert.equal(t.auth.calls.signIn, 0);
  t.gis.resolve({});
  await tick();
  assert.equal(t.buttons()[0].disabled, false);
  assert.equal(t.buttons()[0].textContent, 'Войти через Google');
});

test('вход запускается синхронно внутри клика', async () => {
  const t = setup();
  t.gis.resolve({});
  await tick();
  t.buttons()[0].click();
  assert.equal(t.auth.calls.signIn, 1);
});

test('ошибка входа показывает карточку макета, повторная попытка работает', async () => {
  const t = setup();
  t.gis.resolve({});
  await tick();
  t.auth.setSignIn(() => Promise.reject(err('POPUP_BLOCKED')));
  t.buttons()[0].click();
  await tick();
  assert.equal(t.tag(), 'Окно входа заблокировано');
  assert.ok(hasClass(t.card, 'err'));
  t.auth.setSignIn(() => Promise.resolve({}));
  t.buttons()[0].click();
  await tick();
  assert.equal(t.auth.calls.signIn, 2);
  assert.equal(t.tag(), 'Не подключён');
});

test('во время входа — «Ожидаем Google» без кнопок', async () => {
  const t = setup();
  t.gis.resolve({});
  await tick();
  t.auth.emit('signing_in');
  assert.match(textOf(t.card), /Ожидаем Google/);
  assert.equal(t.buttons().length, 0);
});

test('сбой загрузки скрипта: «Повторить» запускает новую попытку', async () => {
  let attempt = 0;
  const t = setup({ loadGis: () => (++attempt === 1 ? Promise.reject(err('GIS_LOAD_FAILED')) : Promise.resolve({})) });
  await tick();
  assert.equal(t.tag(), 'Сетевая ошибка');
  t.buttons()[0].click();
  await tick();
  assert.equal(t.loads(), 2);
  assert.equal(t.tag(), 'Не подключён');
  assert.equal(t.auth.calls.signIn, 0);
});

test('пустой config: вход заблокирован, скрипт Google не грузится', () => {
  const t = setup({ config: { ...OK_CONFIG, CLIENT_ID: '' } });
  assert.equal(t.loads(), 0);
  assert.equal(t.buttons()[0].disabled, true);
  assert.match(textOf(t.card), /CLIENT_ID/);
});

test('режим relogin', async () => {
  const t = setup({ relogin: true });
  t.gis.resolve({});
  await tick();
  assert.equal(t.card.dataset.mode, 'relogin');
  assert.equal(t.tag(), 'Срок входа истёк');
  assert.equal(t.buttons()[0].textContent, 'Продолжить');
});

test('destroy: отписка, карточка удалена, поздний ответ скрипта ничего не рисует', async () => {
  const t = setup();
  t.page.destroy();
  assert.equal(t.auth.listeners.size, 0);
  assert.equal(t.root.children.length, 0);
  t.gis.resolve({});
  await tick();
  assert.equal(t.root.children.length, 0);
});

test('вход истёк на странице входа: «Войти другим аккаунтом» выходит (стирает подсказку адреса) и показывает обычный вход', async () => {
  const auth = fakeAuth('expired');
  let signOuts = 0;
  auth.signOut = async () => { signOuts += 1; auth.emit('signed_out'); return { revoked: true }; };
  const t = setup({ auth });
  t.gis.resolve();
  await tick();
  assert.deepEqual(t.buttons().map((b) => b.textContent), ['Продолжить', 'Войти другим аккаунтом']);
  t.buttons()[1].click();
  await tick(); await tick();
  assert.equal(signOuts, 1);
  assert.equal(auth.calls.signIn, 0);
  assert.deepEqual(t.buttons().map((b) => b.textContent), ['Войти через Google']);
  t.page.destroy();
  assert.equal(buildLoginView({ gis: 'ready', status: 'expired', relogin: true }).buttons.length, 1, 'поверх открытого раздела — только «Продолжить»');
});
