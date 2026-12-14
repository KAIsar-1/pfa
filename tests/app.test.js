// Тесты ui/app.js: выбор экрана, каркас по макету, истечение сессии, подтверждение выхода.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pickScreen, startApp } from '../ui/app.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';

function fakeAuth() {
  let state = { status: 'signed_out', expiresAt: null, scope: 'scope' };
  const listeners = new Set();
  const calls = { signOut: 0 };
  const set = (status) => { state = { ...state, status }; for (const l of [...listeners]) l(state); };
  return {
    calls, listeners, set,
    getState: () => state,
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn: () => Promise.resolve(state),
    signOut() { calls.signOut += 1; set('signed_out'); return Promise.resolve({ revoked: true }); },
  };
}

const start = () => {
  const auth = fakeAuth();
  const root = new FakeEl('div');
  // проверка таблицы (шаг Б) здесь заглушка: этот файл проверяет каркас, а не обращение к Google
  const sheetOptions = { createApi: () => ({ inspectSpreadsheet: async () => ({ status: 'READY', sheets: [] }), initializeSheets: async () => { throw new Error('запись не ожидается'); } }) };
  const app = startApp({ root, auth, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, sheetOptions });
  return { auth, root, app };
};
const byClass = (root, name) => root.find((n) => hasClass(n, name));
const gearOf = (root) => root.find((n) => hasClass(n, 'round') && !hasClass(n, 'review-link'));
const byTag = (root, tag) => root.find((n) => n.tagName === tag);
const buttonNamed = (root, label) => root.find((n) => n.tagName === 'button' && n.textContent === label);

test('pickScreen', () => {
  assert.equal(pickScreen('signed_out', false), 'login');
  assert.equal(pickScreen('signing_in', false), 'login');
  assert.equal(pickScreen('signed_in', false), 'shell');
  assert.equal(pickScreen('expired', true), 'shell-relogin');
  assert.equal(pickScreen('signing_in', true), 'shell-relogin');
  assert.equal(pickScreen('signed_in', true), 'shell');
});

test('до входа — экран входа с карточкой «Google не подключён»', () => {
  const { root, app } = start();
  assert.equal(root.dataset.screen, 'login');
  assert.ok(byClass(root, 'login-card'));
  assert.ok(byClass(root, 'st'));
  assert.equal(byClass(root, 'shell'), null);
  app.stop();
});

test('после входа — каркас: боковая навигация, шапка со статусом, выход', () => {
  const { auth, root, app } = start();
  auth.set('signed_in');
  assert.equal(root.dataset.screen, 'shell');
  assert.ok(byTag(root, 'aside'));
  assert.ok(byTag(root, 'nav'));
  // меню по макету v3; импорт и настройки — в шапке
  const items = byTag(root, 'nav').find((n) => n.tagName === 'ul').children;
  assert.deepEqual(items.map((li) => byClass(li, 'nav-lbl').textContent), ['Главная', 'Операции', 'Счета', 'Бюджеты']);
  const header = byTag(root, 'header');
  assert.equal(byClass(header, 'hdr-import').attrs['aria-label'], 'Загрузить выписку');
  assert.equal(gearOf(header).attrs['aria-current'], 'page', 'открыты «Настройки»');
  assert.equal(byClass(header, 'status-ok'), null, 'зелёной галочки нет: состояние — в «Настройках» и полосой');
  assert.match(textOf(root), /Вход действует/);
  assert.ok(byClass(root, 'btn-exit'));
  assert.equal(byClass(root, 'login-card'), null);
  app.stop();
});

test('истечение: каркас тот же, в «Настройках» «Нужен вход», поверх карточка; повторный вход её убирает', () => {
  const { auth, root, app } = start();
  auth.set('signed_in');
  const main = byTag(root, 'main');
  auth.set('expired');
  assert.equal(byTag(root, 'main'), main);
  assert.match(textOf(main), /Нужен вход/);
  const banner = main.find((n) => n.dataset?.mode === 'relogin');
  assert.ok(banner);
  assert.match(textOf(banner), /Продолжите работу/);
  auth.set('signed_in');
  assert.equal(main.find((n) => n.dataset?.mode === 'relogin'), null);
  assert.match(textOf(main), /Вход действует/);
  app.stop();
});

test('выход: сначала подтверждение, «Отмена» ничего не делает, «Выйти» отзывает токен', async () => {
  const { auth, root, app } = start();
  auth.set('signed_in');
  byClass(root, 'btn-exit').click();
  const dialog = root.find((n) => n.attrs?.role === 'alertdialog');
  assert.ok(dialog);
  assert.match(textOf(dialog), /Выйти из аккаунта Google\?/);
  assert.equal(auth.calls.signOut, 0);

  buttonNamed(root, 'Отмена').click();
  assert.equal(root.find((n) => n.attrs?.role === 'alertdialog'), null);
  assert.equal(auth.calls.signOut, 0);
  assert.equal(root.dataset.screen, 'shell');

  byClass(root, 'btn-exit').click();
  byClass(root, 'btn-exit').click(); // повторный клик не дублирует диалог
  assert.equal(root.children.length, 1);
  buttonNamed(root, 'Выйти').click();
  await tick();
  assert.equal(auth.calls.signOut, 1);
  assert.equal(root.dataset.screen, 'login');
  assert.equal(root.find((n) => n.dataset?.mode === 'relogin'), null);
  app.stop();
});

test('stop(): подписки сняты', () => {
  const { auth, app } = start();
  auth.set('signed_in');
  app.stop();
  assert.equal(auth.listeners.size, 0);
});

test('ui-файлы входа не используют браузерное хранилище, разметку из строк, console, fetch и не знают о токене', () => {
  for (const name of ['login-page.js', 'session-watch.js', 'app.js', 'icons.js']) {
    const source = fs.readFileSync(fileURLToPath(new URL(`../ui/${name}`, import.meta.url)), 'utf8');
    for (const forbidden of [/localStorage/, /sessionStorage/, /indexedDB/i, /document\.cookie/, /\bconsole\./, /\bfetch\s*\(/, /innerHTML/, /insertAdjacentHTML/, /getAccessToken|ensureToken|access_token/]) {
      assert.doesNotMatch(source, forbidden, `${name}: ${forbidden}`);
    }
  }
});

test('index.html подключает ui/app.js и css/app.css; файл стилей на месте, обе темы', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
  assert.match(html, /<script type="module" src="\.\/ui\/app\.js"><\/script>/);
  assert.match(html, /href="\.\/css\/app\.css"/);
  assert.match(html, /id="app"/);
  const css = fs.readFileSync(fileURLToPath(new URL('../css/app.css', import.meta.url)), 'utf8');
  assert.match(css, /prefers-color-scheme:dark/);
  assert.match(css, /--accent:#0F766E/i);
  assert.match(css, /--accent:#5CC7B8/i);
  const dark = [...css.matchAll(/color-scheme:dark;([^}]+)\}/g)].map((m) => m[1]);
  assert.equal(dark.length, 2, 'тёмная тема: по системе и по выбору');
  assert.equal(dark[0], dark[1], 'цвета двух записей тёмной темы совпадают');
  assert.ok(html.indexOf('js/theme-boot.js') < html.indexOf('css/app.css'), 'тема ставится до отрисовки');
});
