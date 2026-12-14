// Карточка подключения к Google по макету пары А: чистая модель (buildLoginView) и тонкий DOM-слой (mountLoginPage).
// Токен сюда не попадает: видно только состояние auth ({status, expiresAt, scope}) и ошибки AuthError.
// Тексты выводятся как обычный текст (textContent), без разметки. Тексты состояний взяты из макета.
import { AuthError, loadGoogleIdentityServices } from '../js/auth.js';
import { CONFIG } from '../js/config.js';
import { missingSiteConfig } from '../js/spreadsheet-setting.js';
import { createIcon } from './icons.js';

export const ACTION = Object.freeze({ SIGN_IN: 'sign-in', RETRY_GIS: 'retry-gis', OTHER_ACCOUNT: 'other-account', NONE: 'none' });

const CARDS = {
  signedOut: { tag: 'Не подключён', icon: 'user', title: 'Google не подключён', text: 'Чтобы работать с таблицей, войдите в аккаунт Google.' },
  signingIn: { tag: 'Вход выполняется', icon: 'clock', title: 'Ожидаем Google', text: 'Завершите вход в окне Google. Не закрывайте это окно, пока вход не закончится.' },
  relogin: { tag: 'Срок входа истёк', icon: 'refresh', title: 'Продолжите работу', text: 'Google выдаёт вход на час. Нажмите «Продолжить» — окно Google откроется и закроется само.' },
  denied: { tone: 'err', tag: 'Отказ или отмена входа', icon: 'denied', title: 'Доступ не предоставлен', text: 'Вы закрыли окно Google или не разрешили доступ. Без разрешения приложение не сможет работать с вашей таблицей. Войдите снова и разрешите доступ.' },
  blocked: { tone: 'err', tag: 'Окно входа заблокировано', icon: 'window', title: 'Браузер заблокировал окно входа', text: 'Разрешите всплывающие окна для этого сайта в настройках браузера и повторите вход.' },
  network: { tone: 'err', tag: 'Сетевая ошибка', icon: 'wifiOff', title: 'Нет связи с интернетом', text: 'Не удалось связаться с серверами Google. Проверьте подключение к сети и повторите попытку.' },
  unavailable: { tone: 'err', tag: 'Сервис недоступен', icon: 'server', title: 'Google сейчас недоступен', text: 'Сервис Google или Google Таблицы не отвечают. Повторите попытку позже.' },
};

const primary = (label, action = ACTION.SIGN_IN, disabled = false) => ({ label, action, disabled, kind: 'primary' });
const ghost = (label, action) => ({ label, action, disabled: false, kind: 'ghost' });
const secondary = (label, action = ACTION.SIGN_IN, disabled = false) => ({ label, action, disabled, kind: 'secondary' });

/** Какую карточку показать по коду ошибки входа (null — ошибки нет или показывать нечего). */
export function cardForError(error) {
  if (!error) return null;
  if (!(error instanceof AuthError)) return { card: CARDS.unavailable, button: secondary('Повторить') };
  switch (error.code) {
    case 'CANCELLED':
      return null; // вход отменён выходом: сообщение не нужно
    case 'ACCESS_DENIED':
    case 'SCOPE_NOT_GRANTED':
    case 'POPUP_CLOSED':
      return { card: CARDS.denied, button: primary('Войти через Google') };
    case 'POPUP_BLOCKED':
      return { card: CARDS.blocked, button: primary('Повторить вход') };
    case 'GIS_LOAD_FAILED':
      return { card: CARDS.network, button: secondary('Повторить') };
    case 'CONFIG_MISSING':
      return { card: { tone: 'wn', tag: 'Настройка', icon: 'table', title: 'Приложение не настроено', text: error.message }, button: primary('Войти через Google', ACTION.NONE, true) };
    default: // TIMEOUT, TOKEN_ERROR, GIS_NOT_AVAILABLE и всё неожиданное
      return { card: CARDS.unavailable, button: secondary('Повторить') };
  }
}

/**
 * Что показать в карточке.
 * @param {Object} s
 * @param {string}   s.status   signed_out | signing_in | signed_in | expired (из auth.getState())
 * @param {string}   s.gis      loading | ready | failed (загрузка скрипта Google)
 * @param {Error}    s.gisError ошибка загрузки скрипта
 * @param {Error}    s.error    последняя ошибка входа
 * @param {string[]} s.missing  незаполненные настройки config.js
 * @param {boolean}  s.relogin  true: карточка «Нужен повторный вход» поверх приложения
 * @returns {{tone: string, tag: string, icon: string, title: string, text: string, buttons: Array}}
 */
export function buildLoginView({ status = 'signed_out', gis = 'loading', gisError = null, error = null, missing = [], relogin = false } = {}) {
  // W32: истёкший вход (в том числе сразу после открытия страницы) продолжается одной кнопкой.
  const again = relogin || status === 'expired';
  const base = again ? CARDS.relogin : CARDS.signedOut;
  const signLabel = again ? 'Продолжить' : 'Войти через Google';
  const make = (card, buttons) => ({ tone: card.tone ?? '', tag: card.tag, icon: card.icon, title: card.title, text: card.text, buttons });

  if (missing.length) {
    const card = { tone: 'wn', tag: 'Настройка', icon: 'table', title: 'Приложение не настроено', text: `Не заполнены настройки в js/config.js: ${missing.join(', ')}.` };
    return make(card, [primary(signLabel, ACTION.NONE, true)]);
  }
  if (status === 'signing_in') return make(CARDS.signingIn, []);
  if (gis === 'failed') {
    const known = gisError instanceof AuthError && gisError.code === 'GIS_LOAD_FAILED';
    return make(known ? CARDS.network : CARDS.unavailable, [secondary('Повторить', ACTION.RETRY_GIS)]);
  }
  if (gis === 'loading') return make(base, [primary('Загрузка Google…', ACTION.NONE, true)]);
  const failure = cardForError(error);
  if (failure) return make(failure.card, [failure.button]);
  // На странице входа (не поверх открытого раздела) можно сменить аккаунт: выход стирает подсказку адреса.
  return make(base, again && !relogin ? [primary(signLabel), ghost('Войти другим аккаунтом', ACTION.OTHER_ACCOUNT)] : [primary(signLabel)]);
}

/**
 * Подключает карточку к root. Скрипт Google подгружается сразу при открытии: кнопка активна
 * только после этого, иначе браузер может заблокировать окно входа (клик к тому моменту «остыл»).
 * Вход запускается синхронно из обработчика клика. Возвращает { destroy }.
 */
export function mountLoginPage({
  root,
  auth,
  config = CONFIG,
  loadGis = () => loadGoogleIdentityServices(),
  relogin = false,
  documentRef = globalThis.document,
} = {}) {
  if (!root || !auth) throw new TypeError('root и auth обязательны');
  const missing = missingSiteConfig(config); // ID таблицы задаётся после входа, на устройстве (W27)
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const card = make('article', 'st');
  card.dataset.mode = relogin ? 'relogin' : 'login';
  card.setAttribute('role', 'status');
  card.setAttribute('aria-live', 'polite');
  root.append(card);

  let gis = 'loading';
  let gisError = null;
  let error = null;
  let destroyed = false;

  function onAction(action) {
    if (action === ACTION.RETRY_GIS) { preload(); return; }
    if (action === ACTION.OTHER_ACCOUNT) { error = null; auth.signOut().catch(() => {}).finally(() => render()); return; }
    if (action !== ACTION.SIGN_IN) return;
    error = null;
    const attempt = auth.signIn(); // вызов синхронно внутри клика
    render();
    attempt.then(() => { error = null; }, (reason) => { error = reason; }).finally(() => render());
  }

  function render(state = auth.getState()) {
    if (destroyed) return;
    const view = buildLoginView({ status: state.status, gis, gisError, error, missing, relogin });
    card.className = view.tone ? `st ${view.tone}` : 'st';
    card.dataset.view = view.title === CARDS.signedOut.title ? 'start' : 'state'; // «Не подключён» на экране входа не повторяем
    const heading = make('h3');
    heading.append(createIcon(documentRef, view.icon), view.title);
    const buttons = make('div', 'btns');
    for (const spec of view.buttons) {
      const button = make('button', spec.kind, spec.label);
      button.type = 'button';
      button.disabled = spec.disabled;
      button.addEventListener('click', () => onAction(spec.action));
      buttons.append(button);
    }
    card.replaceChildren(make('div', 'tag', view.tag), heading, make('p', null, view.text), ...(view.buttons.length ? [buttons] : []));
  }

  function preload() {
    gis = 'loading';
    gisError = null;
    render();
    Promise.resolve()
      .then(() => loadGis())
      .then(
        () => { if (!destroyed) { gis = 'ready'; render(); } },
        (reason) => { if (!destroyed) { gis = 'failed'; gisError = reason; render(); } },
      );
  }

  const unsubscribe = auth.subscribe((state) => render(state));
  if (!missing.length) preload();
  else render();

  return Object.freeze({
    destroy() {
      destroyed = true;
      unsubscribe();
      card.remove?.();
    },
  });
}
