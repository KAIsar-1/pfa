// Точка входа: страница входа -> каркас приложения (вёрстка по макету пары А). Логика входа живёт в js/auth.js.
// Токен хранится в памяти страницы и, до истечения срока, на устройстве (W32, js/session-store.js):
// экраны импорта и другие подключаются как разделы каркаса в следующих шагах.
import { createAuth } from '../js/auth.js';
import { createSessionStore } from '../js/session-store.js';
import { createIcon } from './icons.js';
import { mountLoginPage } from './login-page.js';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSessionWatch } from './session-watch.js';
import { mountSheetCheck } from './sheet-check.js';
import { mountImportSection } from './import-section.js';
import { mountOperationsSection } from './operations-section.js';

/** login — ещё не входили; shell — вход действует; shell-relogin — сессия истекла, экран остаётся на месте. */
export function pickScreen(status, everSignedIn) {
  if (status === 'signed_in') return 'shell';
  return everSignedIn ? 'shell-relogin' : 'login';
}

/** Разделы каркаса: по макету только эти три (R-14). W35: первый раздел — «Настройки» (вход, таблица, выход);
 * адрес #connection сохранён ради старых ссылок, #settings ведёт туда же. */
const SECTIONS = [
  { id: 'connection', label: 'Настройки', icon: 'user' },
  { id: 'import', label: 'Импорт', icon: 'import' },
  { id: 'operations', label: 'Операции', icon: 'operations' },
];
const SECTION_IDS = SECTIONS.map((section) => section.id);
const LOCKED_HINT = 'Станет доступно, когда таблица подготовлена';
// Неудачная повторная проверка не доказывает, что таблица пропала: разделы остаются на месте.
const SOFT_ERRORS = new Set(['auth', 'rate-limit', 'temporary']);

/** '#import' -> 'import'; '#settings' -> 'connection'; всё неизвестное -> 'connection'. */
export function sectionFromHash(hash) {
  const id = String(hash ?? '').replace(/^#/, '');
  if (id === 'settings') return 'connection';
  return SECTION_IDS.includes(id) ? id : 'connection';
}

/** W35: без адреса раздела приложение само открывает «Импорт», как только таблица готова. */
const openImportWhenReady = (hash) => String(hash ?? '').replace(/^#/, '') === '';

/**
 * Разделы «Импорт» и «Операции» доступны, когда таблица готова. «Готово» запоминается: пока идёт повторный вход
 * или повторная проверка, разделы остаются; пропадают, когда таблицу признали неподходящей или недоступной.
 */
export function nextTableReady(previous, state) {
  if (state.phase === 'ready') return true;
  // «Сменить таблицу»: пока новая не сохранена, работает прежняя таблица (W27).
  if (state.phase === 'choose' && state.cancellable) return nextTableReady(previous, state.previous ?? { phase: 'idle' });
  if (state.phase === 'idle' || state.phase === 'checking' || state.phase === 'syncing' || state.phase === 'conflict' || state.phase === 'creating') return previous;
  if (state.phase === 'error' && SOFT_ERRORS.has(state.error?.kind)) return previous;
  return false;
}

export function startApp({
  root, auth = createAuth({ persist: createSessionStore() }), documentRef = globalThis.document, watchOptions = {}, sheetOptions = {},
  link = createSheetsLink({ auth }), windowRef = globalThis, sections = {},
} = {}) {
  const mountImport = sections.mountImport ?? mountImportSection;
  const mountOperations = sections.mountOperations ?? mountOperationsSection;
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const icon = (name, className) => createIcon(documentRef, name, className);

  let everSignedIn = false;
  let base = null;         // 'login' | 'shell'
  let bannerPage = null;   // карточка «Нужен повторный вход»
  let loginPage = null;
  let shell = null;        // ссылки на изменяемые части каркаса
  let sheetCheck = null;   // проверка таблицы после входа (ui/sheet-check.js)
  let importSection = null;      // создаются при первом открытии и живут, пока таблица готова
  let operationsSection = null;
  let tableReady = false;        // разделы «Импорт» и «Операции» доступны только при готовой таблице
  let requested = sectionFromHash(windowRef?.location?.hash);
  let autoImport = openImportWhenReady(windowRef?.location?.hash);
  let shownSection = null;

  function clearScreen() {
    bannerPage?.destroy();
    loginPage?.destroy();
    sheetCheck?.destroy();
    destroySections();
    bannerPage = null;
    loginPage = null;
    sheetCheck = null;
    tableReady = false;
    shownSection = null;
    shell = null;
    root.replaceChildren();
  }

  function buildLogin() {
    const wrap = make('div', 'login');
    const card = make('section', 'card login-card');
    const brand = make('div', 'login-brand');
    const logo = make('span', 'logo', 'PFA');
    logo.setAttribute('aria-hidden', 'true');
    brand.append(logo, make('h1', null, 'Personal Finance Analyzer'));
    const slot = make('div', 'slot');
    card.append(brand, slot, make('p', 'muted tiny', 'PDF-выписки обрабатываются в браузере. Данные хранятся в вашей Google Таблице.'));
    wrap.append(card);
    root.append(wrap);
    loginPage = mountLoginPage({ root: slot, auth, documentRef });
  }

  function destroySections() {
    importSection?.destroy();
    operationsSection?.destroy();
    importSection = null;
    operationsSection = null;
  }

  /** Раздел не должен ронять каркас: при сбое показываем короткое сообщение на его месте. */
  function safeMount(slot, mount) {
    try {
      return mount();
    } catch {
      const note = make('section', 'card');
      note.append(make('p', null, 'Раздел не удалось открыть. Обновите страницу.'));
      slot.replaceChildren(note);
      return null;
    }
  }

  function renderNav(current) {
    // разметка как в макете пары А: список с role="list", связанный с заголовком группы через aria-labelledby
    const list = make('ul');
    list.setAttribute('role', 'list');
    list.setAttribute('aria-labelledby', 'nav-now');
    for (const section of SECTIONS) {
      const item = make('li');
      if (section.id !== 'connection' && !tableReady) {
        item.className = 'nav-off';
        item.setAttribute('aria-disabled', 'true');
        item.setAttribute('title', `${section.label} · ${LOCKED_HINT}`);
        const text = make('span', 'nav-lbl', section.label);
        text.append(make('span', 'sr-only', ` — ${LOCKED_HINT.toLowerCase()}`));
        item.append(icon(section.icon, 'ico nav-ico'), text);
      } else {
        const isCurrent = section.id === current;
        const link = make('a', isCurrent ? 'nav-import' : 'nav-link');
        link.setAttribute('href', `#${section.id}`);
        link.setAttribute('title', section.label);
        if (isCurrent) link.setAttribute('aria-current', 'page');
        link.append(icon(section.icon, 'ico nav-ico'), make('span', 'nav-lbl', section.label));
        item.append(link);
      }
      list.append(item);
    }
    const group = make('div', 'nav-group');
    const heading = make('p', 'nav-title', 'ТЕКУЩАЯ ВЕРСИЯ · V1.0'); // текст группы из макета
    heading.setAttribute('id', 'nav-now');
    group.append(heading, list);
    shell.nav.replaceChildren(group);
  }

  /** Какой раздел показан: запрошенный адресом, если он доступен, иначе «Подключение». */
  function currentSection() {
    return tableReady || requested === 'connection' ? requested : 'connection';
  }

  function applySection() {
    if (!shell) return;
    const current = currentSection();
    const changed = current !== shownSection;
    shell.title.textContent = SECTIONS.find((section) => section.id === current).label;
    shell.connectionCard.hidden = current !== 'connection';
    shell.importSlot.hidden = current !== 'import';
    shell.operationsSlot.hidden = current !== 'operations';
    renderNav(current);
    if (!tableReady) {
      destroySections();
    } else if (current === 'import' && !importSection) {
      const options = link.onConfirm ? { onConfirm: link.onConfirm } : {}; // пока записи нет, onConfirm не передаётся
      if (link.loadRecentImports && link.cancelImport) options.recentImports = { load: link.loadRecentImports, cancel: link.cancelImport };
      importSection = safeMount(shell.importSlot, () => mountImport({ root: shell.importSlot, documentRef, ...options }));
    } else if (current === 'operations') {
      if (!operationsSection) {
        operationsSection = safeMount(shell.operationsSlot, () => mountOperations({ root: shell.operationsSlot, documentRef, loadTransactions: link.loadTransactions, loadPossibleDuplicates: link.loadPossibleDuplicates, resolveDuplicate: link.resolveDuplicate }));
      } else if (changed) {
        operationsSection.reload(); // после импорта список обновляется при каждом открытии
      }
    }
    if (changed && shownSection !== null) windowRef?.scrollTo?.(0, 0);
    shownSection = current;
  }

  function onSheetState(state) {
    tableReady = nextTableReady(tableReady, state);
    // Только что созданную таблицу показываем в «Настройках» (сообщение о создании), а не уходим в «Импорт».
    if (state.phase === 'ready' && state.created) autoImport = false;
    if (tableReady && autoImport) { autoImport = false; if (requested === 'connection') requested = 'import'; }
    renderSheetLink();
    applySection();
  }

  /** W35: ссылка «Открыть таблицу» в «Настройках». */
  function renderSheetLink() {
    if (!shell) return;
    const id = link.config?.SPREADSHEET_ID;
    if (!tableReady || typeof id !== 'string' || !/^[A-Za-z0-9_-]{25,128}$/.test(id)) { shell.sheetLinkRow.hidden = true; return; }
    shell.sheetLink.setAttribute('href', `https://docs.google.com/spreadsheets/d/${id}/edit`);
    shell.sheetLinkRow.hidden = false;
  }

  function onHashChange() {
    autoImport = false;
    requested = sectionFromHash(windowRef?.location?.hash);
    applySection();
  }

  function buildShell() {
    const wrap = make('div', 'shell');
    const aside = make('aside');
    const brand = make('div', 'brand', 'PFA ');
    brand.append(make('small', null, 'Personal Finance Analyzer'));
    const foot = make('div', 'aside-foot');
    foot.append(make('span', null, 'Локальная обработка PDF'), make('span', null, 'Хранилище: Google Таблицы'));
    const nav = make('nav');
    nav.setAttribute('aria-label', 'Разделы PFA');
    aside.append(brand, nav, foot);

    const workspace = make('div', 'workspace');
    const header = make('header', 'appbar');
    const inner = make('div', 'appbar-in');
    const hbrand = make('div', 'hbrand');
    const logo = make('span', 'logo', 'PFA');
    logo.setAttribute('aria-hidden', 'true');
    hbrand.append(logo, make('span', 'hname', 'Personal Finance Analyzer'));
    const actions = make('div', 'head-actions');
    const statusPill = make('span', 'pill good status-ok');
    statusPill.setAttribute('role', 'img');
    const exit = make('button', 'secondary btn-exit');
    exit.type = 'button';
    exit.setAttribute('aria-label', 'Выйти из аккаунта Google');
    exit.setAttribute('title', 'Выйти');
    exit.append(icon('exit'));
    exit.addEventListener('click', showExitConfirm);
    actions.append(statusPill, exit);
    inner.append(hbrand, actions);
    header.append(inner);

    const main = make('main');
    const confirmSlot = make('div', 'slot');
    const bannerSlot = make('div', 'slot');
    const head = make('div', 'page-head');
    const title = make('h1', null, 'Настройки');
    head.append(make('div', 'eyebrow', 'ЛИЧНЫЕ ФИНАНСЫ / V1.0'), title); // надзаголовок страницы из макета
    const card = make('section', 'card');
    const sectionHead = make('div', 'section-head');
    const titles = make('div');
    titles.append(make('div', 'eyebrow', '01 / GOOGLE SHEETS'), make('h2', null, 'Настройки'));
    const statePill = make('span', 'pill good');
    sectionHead.append(titles, statePill);
    const loginValue = make('b');
    const loginRow = make('div', 'kv');
    loginRow.append(make('span', null, 'Вход в Google'), loginValue);
    const sheetSlot = make('div'); // сюда ui/sheet-check.js кладёт статусы таблицы и карточку состояния
    // W35: ссылка на текущую таблицу и выход из аккаунта — в «Настройках».
    const sheetLinkRow = make('div', 'kv');
    const sheetLink = make('a', null, 'Открыть в Google Таблицах');
    sheetLink.setAttribute('target', '_blank');
    sheetLink.setAttribute('rel', 'noopener noreferrer');
    sheetLinkRow.append(make('span', null, 'Таблица'), sheetLink);
    sheetLinkRow.hidden = true;
    const accountRow = make('div', 'btns settings-exit');
    const exitButton = make('button', 'secondary', 'Выйти из аккаунта Google');
    exitButton.type = 'button';
    exitButton.addEventListener('click', showExitConfirm);
    accountRow.append(exitButton);
    card.append(sectionHead, loginRow, sheetLinkRow, sheetSlot, accountRow);
    const importSlot = make('div');
    const operationsSlot = make('div');
    importSlot.hidden = true;
    operationsSlot.hidden = true;
    main.append(confirmSlot, bannerSlot, head, card, importSlot, operationsSlot);

    workspace.append(header, main);
    wrap.append(aside, workspace);
    root.append(wrap);
    shell = { statusPill, statePill, loginValue, confirmSlot, bannerSlot, exit, nav, title, connectionCard: card, importSlot, operationsSlot, sheetLinkRow, sheetLink };
    // Клиент Sheets общий с разделами; тесты могут подменить createApi через sheetOptions.
    sheetCheck = mountSheetCheck({ root: sheetSlot, auth, documentRef, onState: onSheetState, createApi: () => link.getApi(), config: link.config ?? undefined, tableSync: link.tableSync ?? null, isBusy: () => Boolean(importSection?.isBusy?.()), ...sheetOptions });
    applySection();
  }

  function showExitConfirm() {
    if (!shell || shell.confirmSlot.children.length) return;
    const card = make('article', 'st');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', 'Подтверждение выхода');
    const heading = make('h3');
    heading.append(icon('exit'), 'Выйти из аккаунта Google?');
    const cancel = make('button', 'secondary', 'Отмена');
    cancel.type = 'button';
    cancel.addEventListener('click', hideExitConfirm);
    const confirm = make('button', 'primary', 'Выйти');
    confirm.type = 'button';
    confirm.addEventListener('click', () => {
      everSignedIn = false; // до signOut(): иначе мелькнёт карточка «Нужен повторный вход»
      hideExitConfirm();
      auth.signOut().finally(() => update(auth.getState()));
    });
    const buttons = make('div', 'btns');
    buttons.append(cancel, confirm);
    card.append(make('div', 'tag', 'Подтверждение выхода'), heading, make('p', null, 'Вход будет удалён с этого устройства. Чтобы снова работать с таблицей, потребуется войти в Google ещё раз. Таблица не меняется.'), buttons);
    shell.confirmSlot.append(card);
    cancel.focus?.();
  }

  function hideExitConfirm() {
    shell?.confirmSlot.replaceChildren();
    shell?.exit.focus?.();
  }

  function renderStatus(valid) {
    const label = valid ? 'Google: подключён' : 'Google: нужен повторный вход';
    shell.statusPill.className = `pill ${valid ? 'good' : 'warn'} status-ok`;
    shell.statusPill.setAttribute('aria-label', label);
    shell.statusPill.setAttribute('title', label);
    shell.statusPill.replaceChildren(icon(valid ? 'check' : 'refresh'));
    shell.statePill.className = `pill ${valid ? 'good' : 'warn'}`;
    shell.statePill.textContent = valid ? 'Вход выполнен' : 'Нужен вход';
    shell.loginValue.textContent = valid ? 'Действует' : 'Истёк';
  }

  let accountAsked = false; // адрес аккаунта для «Продолжить» запрашивается один раз за открытие страницы
  function rememberAccount() {
    if (accountAsked || typeof link.rememberAccount !== 'function') return;
    accountAsked = true;
    Promise.resolve().then(() => link.rememberAccount()).catch(() => {});
  }

  function update(state) {
    if (state.status === 'signed_in') { everSignedIn = true; rememberAccount(); }
    else if (state.status === 'signed_out') accountAsked = false;
    const screen = pickScreen(state.status, everSignedIn);
    const nextBase = screen === 'login' ? 'login' : 'shell';
    if (nextBase !== base) {
      base = nextBase;
      clearScreen();
      root.dataset.screen = base;
      if (base === 'login') buildLogin();
      else buildShell();
    }
    if (base === 'shell') {
      renderStatus(screen === 'shell');
      // Каркас не пересобирается при истечении сессии: карточка появляется поверх, содержимое на месте.
      const wantBanner = screen === 'shell-relogin';
      if (wantBanner && !bannerPage) bannerPage = mountLoginPage({ root: shell.bannerSlot, auth, relogin: true, documentRef });
      if (!wantBanner && bannerPage) { bannerPage.destroy(); bannerPage = null; }
    }
  }

  const watch = createSessionWatch({ auth, ...watchOptions });
  const unsubscribe = auth.subscribe(update);
  watch.start();
  windowRef?.addEventListener?.('hashchange', onHashChange);
  update(auth.getState());
  return Object.freeze({
    stop() {
      watch.stop();
      unsubscribe();
      windowRef?.removeEventListener?.('hashchange', onHashChange);
      destroySections();
      bannerPage?.destroy();
      loginPage?.destroy();
      sheetCheck?.destroy();
    },
  });
}

const appRoot = globalThis.document?.getElementById?.('app');
// Страница с доступом к Google Таблице не работает внутри чужого фрейма (frame-ancestors в <meta> браузеры не учитывают).
const framed = (() => { try { return globalThis.top !== globalThis.self; } catch { return true; } })();
if (appRoot && framed) appRoot.textContent = 'Откройте приложение в отдельной вкладке.';
else if (appRoot) startApp({ root: appRoot });
