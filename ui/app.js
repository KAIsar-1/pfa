// Точка входа: страница входа -> каркас приложения (вёрстка по согласованному макету v3, public/ui-mockups-v3.html). Логика входа живёт в js/auth.js.
// Токен хранится в памяти страницы и, до истечения срока, на устройстве (W32, js/session-store.js):
// экраны импорта и другие подключаются как разделы каркаса в следующих шагах.
import { createAuth } from '../js/auth.js';
import { createSessionStore } from '../js/session-store.js';
import { createThemeSetting } from '../js/theme.js';
import { createIcon } from './icons.js';
import { mountLoginPage } from './login-page.js';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSessionWatch } from './session-watch.js';
import { mountSheetCheck } from './sheet-check.js';
import { mountImportSection } from './import-section.js';
import { mountOperationsSection } from './operations-section.js';
import { mountReviewSection } from './review-section.js';
import { mountAccountsSection } from './accounts-section.js';
import { mountBudgetsSection } from './budgets-section.js';
import { mountHomeSection } from './home-section.js';
import { mountSettingsSection } from './settings-section.js';

/** login — ещё не входили; shell — вход действует; shell-relogin — сессия истекла, экран остаётся на месте. */
export function pickScreen(status, everSignedIn) {
  if (status === 'signed_in') return 'shell';
  return everSignedIn ? 'shell-relogin' : 'login';
}

/** Экраны, которые уже работают. «Импорт», «Требуют проверки» и «Настройки» открываются из шапки, остальные — из меню.
 * Адрес #connection сохранён ради старых ссылок, #settings ведёт туда же (W35). */
const SECTIONS = [
  { id: 'home', label: 'Главная' },
  { id: 'connection', label: 'Настройки' },
  { id: 'import', label: 'Импорт выписки', note: 'PDF читается в браузере. Пока вы не подтвердите запись, таблица не меняется.' },
  { id: 'operations', label: 'Операции' },
  { id: 'accounts', label: 'Счета' },
  { id: 'budgets', label: 'Бюджеты' },
  { id: 'review', label: 'Требуют проверки', note: 'Ответьте на вопросы, и доходы с расходами станут точнее.' },
];
/** Меню (боковое и нижняя панель) по макету v3. */
const NAV = [
  { id: 'home', label: 'Главная', icon: 'home' },
  { id: 'operations', label: 'Операции', icon: 'operations' },
  { id: 'accounts', label: 'Счета', icon: 'banks' },
  { id: 'budgets', label: 'Бюджеты', icon: 'budget' },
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

/** W35, W63: без адреса раздела приложение само открывает «Главную», как только таблица готова. */
const openHomeWhenReady = (hash) => String(hash ?? '').replace(/^#/, '') === '';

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

/** Полоса над разделом, когда таблица недоступна, а разделы остаются на месте. null — полосы нет. */
export function tableBanner(state, tableReady, current) {
  if (!tableReady || current === 'connection') return null; // в «Настройках» состояние показывает карточка таблицы
  if (state?.phase === 'conflict') return { title: 'Найдены две таблицы', text: 'На этом устройстве и в аккаунте Google указаны разные таблицы. Выберите в «Настройках», какую использовать.', retry: false };
  if (state?.phase !== 'error' || state.error?.kind === 'auth') return null; // истёкший вход показывает своя карточка
  if (state.error?.kind === 'rate-limit') return { title: 'Google временно ограничил число запросов', text: 'Подождите минуту и проверьте снова. Таблица не изменилась.', retry: true };
  return { title: 'Нет связи с Google Таблицей', text: 'На экране то, что загрузилось раньше. Проверьте интернет и повторите.', retry: true };
}

export function startApp({
  root, auth = createAuth({ persist: createSessionStore() }), documentRef = globalThis.document, watchOptions = {}, sheetOptions = {},
  link = createSheetsLink({ auth }), windowRef = globalThis, sections = {},
  theme = createThemeSetting(),
} = {}) {
  const mountImport = sections.mountImport ?? mountImportSection;
  const mountOperations = sections.mountOperations ?? mountOperationsSection;
  const mountReview = sections.mountReview ?? mountReviewSection;
  const mountAccounts = sections.mountAccounts ?? mountAccountsSection;
  const mountHome = sections.mountHome ?? mountHomeSection;
  const mountBudgets = sections.mountBudgets ?? mountBudgetsSection;
  const mountSettings = sections.mountSettings ?? mountSettingsSection;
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
  let accountsSection = null;
  let homeSection = null;
  let budgetsSection = null;
  let settingsSection = null;    // «Правила категорий» и «Скачать данные»; остальные карточки «Настроек» живут в каркасе
  let wantedBudgets = null;      // переход с «Главной»: месяц и счета для «Бюджетов»
  let wantedFilters = null;      // переход из другого раздела: открыть «Операции» с этими фильтрами
  let reviewSection = null;      // создаётся сразу, как таблица готова: он считает карточки для значка в шапке
  let reviewCount = null;
  let tableReady = false;        // разделы «Импорт» и «Операции» доступны только при готовой таблице
  let requested = sectionFromHash(windowRef?.location?.hash);
  let autoHome = openHomeWhenReady(windowRef?.location?.hash);
  let shownSection = null;
  let lastSection = 'home';      // куда возвращает повторное нажатие на «Настройки»
  let sheetState = { phase: 'idle' };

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
    sheetState = { phase: 'idle' };
    root.replaceChildren();
  }

  function buildLogin() {
    const wrap = make('div', 'login');
    const card = make('section', 'card login-card');
    const brand = make('div', 'login-brand');
    const logo = make('span', 'logo', 'PFA');
    logo.setAttribute('aria-hidden', 'true');
    brand.append(logo, make('h1', null, 'Personal Finance Analyzer'), make('p', 'muted', 'Личные финансы по выпискам банка'));
    const slot = make('div', 'slot');
    const facts = make('ul', 'facts');
    for (const text of ['PDF-выписки читаются в браузере и никуда не отправляются', 'Операции хранятся в вашей Google Таблице', 'Если таблицы ещё нет, она создастся при первом входе']) {
      const item = make('li');
      item.append(icon('check'), make('span', null, text));
      facts.append(item);
    }
    card.append(brand, slot, facts);
    wrap.append(card);
    root.append(wrap);
    loginPage = mountLoginPage({ root: slot, auth, documentRef });
  }

  function destroySections() {
    importSection?.destroy();
    operationsSection?.destroy();
    reviewSection?.destroy();
    accountsSection?.destroy();
    homeSection?.destroy();
    budgetsSection?.destroy();
    settingsSection?.destroy();
    importSection = null;
    operationsSection = null;
    reviewSection = null;
    accountsSection = null;
    homeSection = null;
    budgetsSection = null;
    settingsSection = null;
    wantedBudgets = null;
    reviewCount = null;
    wantedFilters = null;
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

  /** Ссылка каркаса: живёт всё время, пока открыт каркас (фокус не теряется), закрытая — без адреса. */
  function setLink(node, { href, current, enabled }) {
    if (enabled) {
      node.setAttribute('href', href);
      node.removeAttribute('aria-disabled');
      node.removeAttribute('title');
    } else {
      node.removeAttribute('href');
      node.setAttribute('aria-disabled', 'true');
      node.setAttribute('title', LOCKED_HINT);
    }
    if (current) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }

  /** Повторное нажатие на открытый раздел поднимает страницу к началу, раздел не перезагружается. */
  function scrollTopWhenCurrent(node, id) {
    node.addEventListener('click', (event) => {
      if (shownSection !== id || event?.ctrlKey || event?.metaKey || event?.shiftKey) return;
      event?.preventDefault?.();
      const calm = windowRef?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      windowRef?.scrollTo?.({ top: 0, behavior: calm ? 'auto' : 'smooth' });
    });
  }

  function buildNav() {
    const nav = make('nav', 'side');
    nav.setAttribute('aria-label', 'Разделы PFA');
    const list = make('ul');
    list.setAttribute('role', 'list');
    const links = {};
    for (const entry of NAV) {
      const item = make('li');
      links[entry.id] = make('a', 'nav-item');
      links[entry.id].append(icon(entry.icon, 'ico nav-ico'), make('span', 'nav-lbl', entry.label));
      scrollTopWhenCurrent(links[entry.id], entry.id);
      item.append(links[entry.id]);
      list.append(item);
    }
    nav.append(list);
    return { nav, links };
  }

  function renderNav(current) {
    for (const [id, node] of Object.entries(shell.navLinks)) setLink(node, { href: `#${id}`, current: id === current, enabled: tableReady });
    renderReviewLink(current);
    setLink(shell.importLink, { href: '#import', current: current === 'import', enabled: tableReady });
    // Открытые «Настройки» тем же значком закрываются; пока таблица не готова, возвращаться некуда.
    const open = current === 'connection';
    const closes = open && tableReady;
    setLink(shell.settingsLink, { href: closes ? `#${lastSection}` : '#settings', current: open && !closes, enabled: true });
    shell.settingsLink.className = `btn round${open ? ' is-open' : ''}`;
    shell.settingsLink.setAttribute('aria-label', closes ? 'Закрыть настройки' : 'Настройки');
  }

  /** Значок с числом карточек. Если проверять нечего, его нет. */
  function renderReviewLink(current) {
    const total = tableReady ? reviewCount ?? 0 : 0;
    shell.reviewLink.hidden = total === 0;
    setLink(shell.reviewLink, { href: '#review', current: current === 'review', enabled: tableReady });
    shell.reviewLink.className = `btn round review-link${current === 'review' ? ' is-open' : ''}`;
    shell.reviewLink.setAttribute('aria-label', `Требуют проверки: ${total}`);
    shell.reviewBadge.textContent = total > 99 ? '99+' : String(total);
  }

  function renderTableBanner(current) {
    const view = tableBanner(sheetState, tableReady, current);
    const key = view?.title ?? '';
    if (shell.tableBannerKey === key) return; // без повторного объявления диктором
    shell.tableBannerKey = key;
    if (!view) { shell.tableBanner.replaceChildren(); return; }
    const box = make('div', 'notice warning banner');
    const text = make('div');
    text.append(make('b', null, view.title), make('p', null, view.text));
    const buttons = make('div', 'btns');
    if (view.retry) {
      const retry = make('button', 'secondary', 'Проверить снова');
      retry.type = 'button';
      retry.addEventListener('click', () => { sheetCheck?.controller.check(); });
      buttons.append(retry);
    }
    const settings = make('a', 'btn secondary', 'Открыть настройки');
    settings.setAttribute('href', '#settings');
    buttons.append(settings);
    box.append(text, buttons);
    shell.tableBanner.replaceChildren(box);
  }

  /** Какой раздел показан: запрошенный адресом, если он доступен, иначе «Подключение». */
  function currentSection() {
    return tableReady || requested === 'connection' ? requested : 'connection';
  }

  function applySection() {
    if (!shell) return;
    const current = currentSection();
    const changed = current !== shownSection;
    if (current !== 'connection') lastSection = current;
    const section = SECTIONS.find((entry) => entry.id === current);
    shell.title.textContent = section.label;
    shell.note.textContent = section.note ?? '';
    shell.note.hidden = !section.note;
    shell.settings.hidden = current !== 'connection';
    shell.importSlot.hidden = current !== 'import';
    shell.operationsSlot.hidden = current !== 'operations';
    shell.reviewSlot.hidden = current !== 'review';
    shell.accountsSlot.hidden = current !== 'accounts';
    shell.homeSlot.hidden = current !== 'home';
    shell.budgetsSlot.hidden = current !== 'budgets';
    shell.operationsActions.hidden = current !== 'operations';
    shell.accountsActions.hidden = current !== 'accounts';
    shell.budgetsActions.hidden = current !== 'budgets';
    if (!tableReady) destroySections();
    renderNav(current);
    renderTableBanner(current);
    if (tableReady && link.loadReview) {
      if (!reviewSection) {
        reviewSection = safeMount(shell.reviewSlot, () => mountReview({
          root: shell.reviewSlot, documentRef, loadReview: link.loadReview, resolveDuplicate: link.resolveDuplicate, editor: link.editor,
          onCount: (total) => { reviewCount = total; homeSection?.setReview(total); if (shell) renderReviewLink(currentSection()); },
        }));
      } else if (changed && current === 'review') {
        reviewSection.reload();
      }
    }
    // После записи или отмены импорта вопросы другие: число в шапке обновляется сразу.
    const thenReview = (run) => async (...args) => { const result = await run(...args); reviewSection?.reload(); return result; };
    if (!tableReady) {
      // разделы закрыты
    } else if (current === 'import' && !importSection) {
      const options = link.onConfirm ? { onConfirm: thenReview(link.onConfirm) } : {}; // пока записи нет, onConfirm не передаётся
      if (link.loadRecentImports && link.cancelImport) options.recentImports = { load: link.loadRecentImports, cancel: thenReview(link.cancelImport) };
      if (link.loadImportLog) options.loadImportLog = link.loadImportLog;
      importSection = safeMount(shell.importSlot, () => mountImport({ root: shell.importSlot, documentRef, ...options }));
    } else if (current === 'operations') {
      if (!operationsSection) {
        operationsSection = safeMount(shell.operationsSlot, () => mountOperations({ root: shell.operationsSlot, documentRef, actionsRoot: shell.operationsActions, loadTransactions: link.loadTransactions, editor: link.editor, onChanged: (result) => { reviewSection?.apply(result); } }));
      } else if (changed) {
        operationsSection.reload(); // после импорта список обновляется при каждом открытии
      }
      if (wantedFilters) operationsSection?.show?.(wantedFilters);
      wantedFilters = null;
    } else if (current === 'accounts' && link.editor) {
      if (!accountsSection) {
        accountsSection = safeMount(shell.accountsSlot, () => mountAccounts({
          root: shell.accountsSlot, documentRef, actionsRoot: shell.accountsActions, loadTransactions: link.loadTransactions, editor: link.editor,
          onChanged: (result) => { reviewSection?.apply(result); }, openOperations: (wanted) => { wantedFilters = wanted; },
        }));
      } else if (changed) {
        accountsSection.reload();
      }
    } else if (current === 'home' && link.editor) {
      if (!homeSection) {
        homeSection = safeMount(shell.homeSlot, () => mountHome({
          root: shell.homeSlot, documentRef, loadTransactions: link.loadTransactions, editor: link.editor, reviewCount,
          onChanged: (result) => { reviewSection?.apply(result); }, openOperations: (filters) => { wantedFilters = filters; },
          openBudgets: (wanted) => { wantedBudgets = wanted; },
        }));
      } else if (changed) {
        homeSection.reload();
      }
    } else if (current === 'budgets' && link.editor) {
      if (!budgetsSection) {
        budgetsSection = safeMount(shell.budgetsSlot, () => mountBudgets({
          root: shell.budgetsSlot, documentRef, actionsRoot: shell.budgetsActions, loadTransactions: link.loadTransactions, editor: link.editor,
          onChanged: (result) => { reviewSection?.apply(result); }, openOperations: (wanted) => { wantedFilters = wanted; },
        }));
      } else if (changed) {
        budgetsSection.reload();
      }
      if (wantedBudgets) budgetsSection?.show?.(wantedBudgets);
      wantedBudgets = null;
    } else if (current === 'connection' && link.editor?.loadRules) {
      if (!settingsSection) {
        settingsSection = safeMount(shell.rulesSlot, () => mountSettings({ rulesRoot: shell.rulesSlot, exportRoot: shell.exportSlot, documentRef, loadTransactions: link.loadTransactions, editor: link.editor }));
      } else if (changed) {
        settingsSection.reload();
      }
    }
    if (changed && shownSection !== null) windowRef?.scrollTo?.(0, 0);
    shownSection = current;
  }

  function onSheetState(state) {
    sheetState = state;
    tableReady = nextTableReady(tableReady, state);
    // Только что созданную таблицу показываем в «Настройках» (сообщение о создании), а не уходим на «Главную».
    if (state.phase === 'ready' && state.created) autoHome = false;
    if (tableReady && autoHome) { autoHome = false; if (requested === 'connection') requested = 'home'; }
    renderSheetLink();
    renderTablePill(state);
    applySection();
  }

  function renderTablePill(state) {
    if (!shell) return;
    const busy = ['idle', 'checking', 'syncing', 'creating', 'initializing'].includes(state.phase);
    const [text, tone] = state.phase === 'ready' ? ['Подготовлена', ' good'] : busy ? ['Проверяется', ''] : ['Требует внимания', ' warn'];
    shell.tablePill.className = `pill${tone}`;
    shell.tablePill.textContent = text;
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
    autoHome = false;
    requested = sectionFromHash(windowRef?.location?.hash);
    applySection();
  }

  function settingsCard(title, pill) {
    const card = make('section', 'card');
    const head = make('div', 'section-head');
    head.append(make('h2', null, title), ...(pill ? [pill] : []));
    card.append(head);
    return card;
  }

  function buildThemeRow() {
    const row = make('div', 'kv theme-row');
    const group = make('div', 'seg');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', 'Тема');
    for (const [value, label] of [['system', 'Система'], ['light', 'Светлая'], ['dark', 'Тёмная']]) {
      const option = make('label', 'seg-item');
      const input = make('input');
      input.type = 'radio';
      input.name = 'pfa-theme';
      input.value = value;
      input.checked = value === theme.get();
      input.addEventListener('change', () => { if (input.checked) theme.set(value); });
      option.append(input, make('span', null, label));
      group.append(option);
    }
    row.append(make('span', null, 'Тема'), group);
    return row;
  }

  function buildShell() {
    const wrap = make('div', 'shell');
    const aside = make('aside');
    const brand = make('div', 'brand', 'PFA ');
    brand.append(make('small', null, 'Personal Finance Analyzer'));
    const foot = make('div', 'aside-foot');
    foot.append(make('span', null, 'Выписки читаются в браузере'), make('span', null, 'Хранилище: Google Таблица'));
    const { nav, links: navLinks } = buildNav();
    aside.append(brand, nav, foot);

    const workspace = make('div', 'workspace');
    const header = make('header', 'appbar');
    const inner = make('div', 'appbar-in');
    const importLink = make('a', 'btn primary hdr-import');
    importLink.setAttribute('aria-label', 'Загрузить выписку');
    importLink.append(icon('plus'), make('span', 'hdr-lbl', 'Загрузить выписку'));
    scrollTopWhenCurrent(importLink, 'import');
    const actions = make('div', 'head-actions');
    const settingsLink = make('a', 'btn round');
    settingsLink.setAttribute('aria-label', 'Настройки');
    settingsLink.append(icon('settings'));
    const reviewLink = make('a', 'btn round review-link');
    const reviewBadge = make('span', 'review-badge');
    reviewBadge.setAttribute('aria-hidden', 'true');
    reviewLink.append(icon('review'), reviewBadge);
    reviewLink.hidden = true;
    scrollTopWhenCurrent(reviewLink, 'review');
    actions.append(reviewLink, settingsLink);
    inner.append(importLink, actions);
    header.append(inner);

    const main = make('main');
    const bannerSlot = make('div', 'slot');
    const tableBannerSlot = make('div', 'slot');
    tableBannerSlot.setAttribute('role', 'alert');
    const head = make('div', 'page-head');
    const title = make('h1', null, 'Настройки');
    const note = make('p', 'muted');
    note.hidden = true;
    // Кнопки раздела — справа от заголовка; раздел сам кладёт их в своё место.
    const headActions = make('div', 'page-actions');
    const operationsActions = make('div', 'slot');
    const accountsActions = make('div', 'slot');
    const budgetsActions = make('div', 'slot');
    headActions.append(operationsActions, accountsActions, budgetsActions);
    head.append(title, note, headActions);

    const settings = make('div', 'grid two settings');
    const tablePill = make('span', 'pill');
    const tableCard = settingsCard('Google Таблица', tablePill);
    const sheetSlot = make('div'); // сюда ui/sheet-check.js кладёт статусы таблицы и карточку состояния
    // W35: ссылка на текущую таблицу и выход из аккаунта — в «Настройках».
    const sheetLinkRow = make('div', 'kv');
    const sheetLink = make('a', 'btn secondary', 'Открыть таблицу');
    sheetLink.setAttribute('target', '_blank');
    sheetLink.setAttribute('rel', 'noopener noreferrer');
    sheetLinkRow.append(make('span', null, 'Файл таблицы'), sheetLink);
    sheetLinkRow.hidden = true;
    tableCard.append(sheetLinkRow, sheetSlot);

    const statePill = make('span', 'pill');
    const accountCard = settingsCard('Аккаунт', statePill);
    const loginValue = make('b');
    const loginRow = make('div', 'kv');
    loginRow.append(make('span', null, 'Вход на этом устройстве'), loginValue);
    const exitRow = make('div', 'actions');
    const exit = make('button', 'secondary btn-exit', 'Выйти из аккаунта Google');
    exit.type = 'button';
    exit.addEventListener('click', showExitConfirm);
    exitRow.append(exit);
    const confirmSlot = make('div', 'slot');
    accountCard.append(loginRow, make('p', 'muted tiny', 'Своего сервера у приложения нет. На этом устройстве хранятся только вход, ссылка на таблицу и тема.'), exitRow, confirmSlot);

    const themeCard = settingsCard('Оформление');
    themeCard.append(buildThemeRow());
    const side = make('div', 'stack');
    // operations-section: цвета категорий, окна и галочки — как в разделах с операциями
    const rulesSlot = make('div', 'operations-section');
    const exportSlot = make('div', 'operations-section');
    const left = make('div', 'stack');
    left.append(tableCard, accountCard);
    side.append(rulesSlot, exportSlot, themeCard);
    settings.append(left, side);

    const importSlot = make('div');
    const operationsSlot = make('div');
    importSlot.hidden = true;
    operationsSlot.hidden = true;
    const reviewSlot = make('div');
    reviewSlot.hidden = true;
    const accountsSlot = make('div');
    accountsSlot.hidden = true;
    const homeSlot = make('div');
    homeSlot.hidden = true;
    const budgetsSlot = make('div');
    budgetsSlot.hidden = true;
    main.append(bannerSlot, tableBannerSlot, head, settings, importSlot, operationsSlot, reviewSlot, accountsSlot, homeSlot, budgetsSlot);

    workspace.append(header, main);
    wrap.append(aside, workspace);
    root.append(wrap);
    shell = { statePill, loginValue, confirmSlot, bannerSlot, tableBanner: tableBannerSlot, tableBannerKey: '', exit, exitRow, navLinks, importLink, settingsLink, reviewLink, reviewBadge, reviewSlot, accountsSlot, homeSlot, budgetsSlot, rulesSlot, exportSlot, operationsActions, accountsActions, budgetsActions, title, note, settings, tablePill, importSlot, operationsSlot, sheetLinkRow, sheetLink };
    // Клиент Sheets общий с разделами; тесты могут подменить createApi через sheetOptions.
    sheetCheck = mountSheetCheck({ root: sheetSlot, auth, documentRef, onState: onSheetState, createApi: () => link.getApi(), config: link.config ?? undefined, tableSync: link.tableSync ?? null, isBusy: () => Boolean(importSection?.isBusy?.()), ...sheetOptions });
    applySection();
  }

  function showExitConfirm() {
    if (!shell || shell.confirmSlot.children.length) return;
    const card = make('article', 'st');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', 'Подтверждение выхода');
    shell.exitRow.hidden = true;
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
    card.append(heading, make('p', null, 'Вход будет удалён с этого устройства. Чтобы снова работать с таблицей, потребуется войти в Google ещё раз. Таблица не меняется.'), buttons);
    shell.confirmSlot.append(card);
    cancel.focus?.();
  }

  function hideExitConfirm() {
    if (!shell) return;
    shell.confirmSlot.replaceChildren();
    shell.exitRow.hidden = false;
    shell.exit.focus?.();
  }

  /** Время, до которого действует вход: «до 14:32»; если срок неизвестен — просто «действует». */
  function renderStatus(valid, expiresAt) {
    const until = valid && Number.isFinite(expiresAt) ? new Date(expiresAt) : null;
    const time = until && `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
    shell.statePill.className = `pill ${valid ? 'good' : 'warn'}`;
    shell.statePill.textContent = valid ? 'Вход действует' : 'Нужен вход';
    shell.loginValue.textContent = !valid ? 'истёк' : time ? `до ${time}` : 'действует';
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
      renderStatus(screen === 'shell', state.expiresAt);
      // Каркас не пересобирается при истечении сессии: карточка появляется поверх, содержимое на месте.
      const wantBanner = screen === 'shell-relogin';
      if (wantBanner && !bannerPage) bannerPage = mountLoginPage({ root: shell.bannerSlot, auth, relogin: true, documentRef });
      if (!wantBanner && bannerPage) { bannerPage.destroy(); bannerPage = null; }
    }
  }

  const watch = createSessionWatch({ auth, ...watchOptions });
  const unsubscribe = auth.subscribe(update);
  watch.start();
  theme.apply();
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
