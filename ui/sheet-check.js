// Проверка таблицы после входа (шаг Б): доступ к SPREADSHEET_ID, структура листов, создание листов после подтверждения.
// Структура как у login-page.js: чистая модель (buildSheetView), контроллер состояний (createSheetCheck)
// и тонкий DOM-слой (mountSheetCheck). Все обращения к таблице идут через js/sheets-api.js.
//
// Правила записи (ТЗ 1.3 §15.2, §26.5, §26.11; спецификация §8.8.3):
//  - до явного подтверждения выполняется только чтение: inspectSpreadsheet() делает одни GET-запросы;
//  - создание листов — единственный вызов initializeSheets({ confirmed: true }); он возможен только из
//    состояния «confirm», в которое пользователь попадает отдельным кликом, и запускается вторым кликом;
//  - подтверждение не переживает смену сессии, отмену, выход, ошибку: после них всё начинается с чтения;
//  - ошибки показываются своими текстами; текст ответа сервера и токен в интерфейс не попадают.
import { createSheetsApi, SHEET_ORDER, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { resolveConfig, parseSpreadsheetInput, storeSpreadsheetId, readStoredSpreadsheetId, clearStoredSpreadsheetId, markTableCreated, takeTableCreatedNotice } from '../js/spreadsheet-setting.js';
import { createIcon } from './icons.js';

export const ACTION = Object.freeze({
  CHECK: 'check', PREPARE: 'prepare', CONFIRM: 'confirm', CANCEL: 'cancel', SIGN_IN: 'sign-in', NONE: 'none',
  CHOOSE: 'choose', SAVE: 'save', CANCEL_CHOOSE: 'cancel-choose', FORGET: 'forget',
  USE_DRIVE: 'use-drive', USE_LOCAL: 'use-local',
});

// Тексты. ВАЖНО: часть формулировок взята из ТЗ 1.3 §26.11 и спецификации §4.5/§8.8, заголовок «Таблица не
// подготовлена» — из задания; HTML-макет пары А (pfa-pair-a-*-r1.html) при сборке прочитать не удалось.
// Все строки собраны здесь, чтобы сверить с макетом и поправить в одном месте.
const TEXTS = {
  checking: { tag: 'Проверка таблицы', icon: 'clock', title: 'Проверяем таблицу', text: 'Читаем список листов и заголовки. Таблица при этом не изменяется.' },
  ready: { tone: 'ok', tag: 'Таблица готова', icon: 'check', title: 'Таблица подготовлена', text: 'Все 10 листов на месте, заголовки совпадают. Таблица не изменялась.' },
  initialized: { tone: 'ok', tag: 'Таблица готова', icon: 'check', title: 'Листы созданы', text: 'Все 10 листов созданы, порядок и заголовки проверены повторным чтением.' },
  notPrepared: { tone: 'wn', tag: 'Таблица не подготовлена', icon: 'table', title: 'Таблица доступна, но не подготовлена', text: 'Перед первым импортом таблицу нужно подготовить. Подготовка изменит выбранную таблицу, поэтому начнётся только после вашего подтверждения.' },
  confirm: { tone: 'wn', tag: 'Подтверждение', icon: 'lock', title: 'Создать листы в таблице?', text: 'Данные в существующих листах не удаляются. Если листы создадутся не полностью, их можно будет дособрать повторной подготовкой.' },
  initializing: { tag: 'Создание листов', icon: 'clock', title: 'Создаём листы', text: 'Не закрывайте страницу, пока создание не закончится.' },
  mismatch: { tone: 'err', tag: 'Структура несовместима', icon: 'denied', title: 'Структура таблицы не подходит', text: 'Приложение ничего не создаёт, не переименовывает и не удаляет: данные в таблице сохранены. Используйте пустую таблицу или таблицу с нужными листами.' },
  denied: { tone: 'err', tag: 'Нет доступа к таблице', icon: 'lock', title: 'Нет доступа к Google Таблице', text: 'У этого аккаунта нет прав на выбранную таблицу. Войдите в другой аккаунт или попросите владельца таблицы дать вам доступ.' },
  notFound: { tone: 'err', tag: 'Таблица не найдена', icon: 'table', title: 'Таблица не найдена', text: 'Таблица не найдена или недоступна по указанному адресу. Проверьте права доступа: аккаунт Google должен иметь доступ к таблице. Если доступ есть, а ошибка остаётся, обратитесь к владельцу приложения.' },
  auth: { tone: 'wn', tag: 'Нужен повторный вход', icon: 'refresh', title: 'Сеанс Google истёк, войдите повторно', text: 'Срок входа истёк. Чтобы продолжить, войдите в Google ещё раз.' },
  rate: { tone: 'err', tag: 'Лимит запросов', icon: 'server', title: 'Слишком много запросов', text: 'Google Таблицы временно ограничили число запросов. Подождите немного и проверьте снова.' },
  temporary: { tone: 'err', tag: 'Временная ошибка', icon: 'wifiOff', title: 'Не удалось связаться с Google Таблицами', text: 'Проверьте подключение к сети и повторите проверку. Таблица не изменялась.' },
  initUnknown: { tone: 'err', tag: 'Результат неизвестен', icon: 'server', title: 'Создание листов могло выполниться частично', text: 'Связь с Google Таблицами прервалась во время создания. Ничего не удалялось. Сначала проверьте, что получилось: повторное создание возможно только после нового подтверждения.' },
  initFailed: { tone: 'err', tag: 'Ошибка создания', icon: 'server', title: 'Листы созданы не полностью', text: 'Создание остановилось. Ничего не удалялось. Проверьте таблицу: повторное создание возможно только после нового подтверждения.' },
  initBlocked: { tone: 'err', tag: 'Создание остановлено', icon: 'denied', title: 'Создание листов остановлено', text: 'Структура таблицы не подходит для автоматического создания. Данные не удалялись и не переименовывались. Проверьте таблицу.' },
  choose: { tone: 'wn', tag: 'Таблица', icon: 'table', title: 'Подключите Google Таблицу', text: 'Вставьте ссылку на свою Google Таблицу из адресной строки браузера. Ссылка хранится только в этом браузере: на сайт и в код приложения она не попадает. На другом устройстве её нужно вставить ещё раз.' },
  chooseDrive: { tone: 'wn', tag: 'Таблица', icon: 'table', title: 'Подключите Google Таблицу', text: 'Вставьте ссылку на свою Google Таблицу из адресной строки браузера. Она запомнится в вашем аккаунте Google (в скрытой папке приложения на Диске) и в этом браузере, на других устройствах вставлять её не нужно. На сайт и в код приложения ссылка не попадает.' },
  syncing: { tag: 'Настройки', icon: 'clock', title: 'Ищем вашу таблицу', text: 'Читаем настройки приложения в вашем Google Диске. Таблица при этом не изменяется.' },
  creating: { tag: 'Новая таблица', icon: 'clock', title: 'Создаём вашу таблицу', text: 'Таблицы для этого аккаунта ещё нет. Создаём «PFA — личные финансы» в вашем Google Диске и готовим листы. Не закрывайте страницу.' },
  created: { tone: 'ok', tag: 'Таблица создана', icon: 'check', title: 'Создана новая таблица', text: 'В вашем Google Диске создана таблица «PFA — личные финансы», листы подготовлены. Если у вас уже есть таблица с данными, выберите её через «Сменить таблицу».' },
  createFailed: { tone: 'err', tag: 'Таблица не создана', icon: 'server', title: 'Не удалось создать таблицу', text: 'Связь с Google прервалась, таблица не создана. Повторите или вставьте ссылку на свою таблицу через «Сменить таблицу».' },
  conflict: { tone: 'wn', tag: 'Две таблицы', icon: 'table', title: 'В аккаунте сохранена другая таблица', text: 'В вашем аккаунте Google запомнена одна таблица, а в этом браузере — другая. Какую использовать? Выбранная запомнится в аккаунте; вторая таблица не меняется.' },
};
// W33: пояснение к карточке, если настройки с Диска не загружены или доступ к Диску не выдан.
const DRIVE_NOTES = Object.freeze({
  'drive-error': ' Настройки с Google Диска сейчас не загружены: используется таблица, сохранённая в этом браузере.',
  'drive-off': ' Доступ к Google Диску не выдан: таблица запоминается только в этом браузере.',
});
const CHOOSE_FIELD = Object.freeze({ label: 'Ссылка на Google Таблицу', placeholder: 'https://docs.google.com/spreadsheets/d/…' });
const CHOOSE_ERRORS = Object.freeze({
  busy: 'Сейчас идёт запись импорта. Дождитесь её окончания и повторите.',
  invalid: 'Это не похоже на ссылку на Google Таблицу. Скопируйте адрес таблицы целиком из адресной строки.',
  storage: 'Браузер не дал сохранить или убрать ссылку (возможно, запрещено хранение данных сайта). Разрешите его и повторите.',
  drive: 'Не удалось запомнить таблицу в Google Диске. Проверьте подключение и повторите.',
});
const AFTER_WRITE_NOTE = ' Часть листов могла быть уже создана: проверьте таблицу.';

const ROW_VALUES = {
  tableUnchecked: 'Не проверена', tableNotChosen: 'Не выбрана', tableChecking: 'Проверяется…', tableOk: 'Доступна', tableDown: 'Недоступна', tableFailed: 'Не удалось проверить',
  structureNone: '—', structureReady: 'Готова', structureNeedsInit: 'Требует инициализации', structureMismatch: 'Несовместима',
  checkedNone: '—',
};

const PLAN_NOTES = {
  create: 'будет создан',
  rename: (from) => `«${from}» будет переименован в Transactions`,
  exists: 'уже есть, не изменяется',
  headers: 'лист пуст, будут записаны заголовки',
};

const button = (label, action, kind = 'secondary', disabled = false) => ({ label, action, kind, disabled });
const CHECK_AGAIN = button('Проверить снова', ACTION.CHECK);
const CHANGE_SHEET = button('Сменить таблицу', ACTION.CHOOSE);

// ---------- модель ----------

/** Что делать с результатом inspectSpreadsheet(): готово / можно подготовить / нельзя трогать. */
export function classifyInspection(inspection) {
  const sheets = Array.isArray(inspection?.sheets) ? inspection.sheets : [];
  const titles = sheets.map((sheet) => sheet.title);
  const known = new Set(SHEET_ORDER);
  const extra = Array.isArray(inspection?.extraSheets) ? inspection.extraSheets : [];
  const defaults = titles.filter((title) => !known.has(title) && !extra.includes(title));
  const populated = inspection?.populated ?? {};
  const problems = [];
  switch (inspection?.status) {
    case 'READY':
      return { phase: 'ready', problems };
    case 'EMPTY':
      return { phase: 'not-prepared', problems };
    case 'PARTIAL':
      // initializeSheets() допускает стандартный лист только как единственный: рядом с другими листами он
      // даёт отказ, поэтому такую таблицу не предлагаем «подготовить», а показываем как несовместимую.
      if (defaults.length) {
        problems.push(`Стандартный лист «${defaults[0]}» находится рядом с другими листами`);
        return { phase: 'mismatch', problems };
      }
      return { phase: 'not-prepared', problems };
    default:
      if (extra.length) problems.push(`Лишние листы: ${extra.join(', ')}`);
      for (const name of defaults) if (populated[name]) problems.push(`Лист «${name}» содержит данные или заголовки`);
      if (inspection?.headerIssues && Object.keys(inspection.headerIssues).length) problems.push(`Заголовки не совпадают с нужными: ${Object.keys(inspection.headerIssues).join(', ')}`);
      if (inspection?.orderMismatch) problems.push('Порядок листов отличается от нужного');
      if (!problems.length) problems.push('Структура листов не соответствует ожидаемой');
      return { phase: 'mismatch', problems };
  }
}

/** План подготовки: ровно 10 листов в нужном порядке с заголовками и действием над каждым. */
export function buildPlan(inspection) {
  const existing = new Set((inspection?.sheets ?? []).map((sheet) => sheet.title));
  return SHEET_ORDER.map((name, index) => {
    let action = 'headers';
    if (inspection?.status === 'EMPTY' && index === 0) action = 'rename';
    else if (!existing.has(name)) action = 'create';
    else if (inspection?.populated?.[name]) action = 'exists';
    const note = action === 'rename' ? PLAN_NOTES.rename(inspection.defaultSheet) : PLAN_NOTES[action];
    return { name, headers: [...SHEET_SCHEMAS[name]], action, note };
  });
}

/** Код ошибки sheets-api -> вид ошибки интерфейса. Тексты ответа сервера не используются. */
export function describeError(error, { duringInit = false } = {}) {
  const code = typeof error?.code === 'string' ? error.code : '';
  let kind;
  switch (code) {
    case 'ACCESS_DENIED': kind = 'denied'; break;
    case 'SPREADSHEET_NOT_FOUND': kind = 'not-found'; break;
    case 'AUTH_REQUIRED': kind = 'auth'; break;
    case 'RATE_LIMITED': kind = 'rate-limit'; break;
    case 'UNKNOWN_WRITE_RESULT':
    case 'APPEND_VERIFICATION_UNKNOWN':
    case 'WRITE_RESULT_CONFLICT':
    case 'APPEND_POST_WRITE_CONFLICT': kind = 'init-unknown'; break;
    case 'SCHEMA_MISMATCH': kind = duringInit ? 'init-blocked' : 'temporary'; break;
    default: kind = duringInit ? 'init-failed' : 'temporary';
  }
  return { kind, afterWrite: duringInit };
}

const ERROR_CARDS = {
  denied: [TEXTS.denied, [CHECK_AGAIN, CHANGE_SHEET]],
  'not-found': [TEXTS.notFound, [CHECK_AGAIN, CHANGE_SHEET]],
  auth: [TEXTS.auth, [button('Продолжить', ACTION.SIGN_IN, 'primary')]],
  'rate-limit': [TEXTS.rate, [CHECK_AGAIN]],
  temporary: [TEXTS.temporary, [CHECK_AGAIN]],
  'init-unknown': [TEXTS.initUnknown, [button('Проверить таблицу', ACTION.CHECK, 'primary')]],
  'init-failed': [TEXTS.initFailed, [button('Проверить таблицу', ACTION.CHECK, 'primary')]],
  'init-blocked': [TEXTS.initBlocked, [button('Проверить таблицу', ACTION.CHECK, 'primary')]],
};
const ALWAYS_AFTER_WRITE = new Set(['init-unknown', 'init-failed', 'init-blocked']);

export const formatTime = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return ROW_VALUES.checkedNone;
  const two = (n) => String(n).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};

function rowsFor(state) {
  const checked = formatTime(state.checkedAt);
  const make = (table, structure) => ({ table, structure, checked });
  switch (state.phase) {
    case 'checking': case 'syncing': return make(ROW_VALUES.tableChecking, ROW_VALUES.structureNone);
    case 'conflict': case 'creating': case 'create-failed': return make(ROW_VALUES.tableNotChosen, ROW_VALUES.structureNone);
    case 'choose': return state.cancellable ? rowsFor(state.previous ?? { phase: 'idle' }) : make(ROW_VALUES.tableNotChosen, ROW_VALUES.structureNone);
    case 'ready': return make(ROW_VALUES.tableOk, ROW_VALUES.structureReady);
    case 'not-prepared': case 'confirm': case 'initializing': return make(ROW_VALUES.tableOk, ROW_VALUES.structureNeedsInit);
    case 'mismatch': return make(ROW_VALUES.tableOk, ROW_VALUES.structureMismatch);
    case 'error': {
      const down = state.error?.kind === 'denied' || state.error?.kind === 'not-found';
      return make(down ? ROW_VALUES.tableDown : ROW_VALUES.tableFailed, ROW_VALUES.structureNone);
    }
    default: return make(ROW_VALUES.tableUnchecked, ROW_VALUES.structureNone);
  }
}

/**
 * Что показать. Возвращает { card, rows }: card — null, если показывать нечего (вход не выполнен).
 * card: { tone, tag, icon, title, text, items, buttons }; items — строки списка или пункты плана.
 */
export function buildSheetView(state = { phase: 'idle' }) {
  const rows = rowsFor(state);
  const note = DRIVE_NOTES[state.driveNote] ?? '';
  const make = (card, buttons, items = [], text = card.text, form = null) => ({ tone: card.tone ?? '', tag: card.tag, icon: card.icon, title: card.title, text, items, buttons, form });
  switch (state.phase) {
    case 'checking':
      return { rows, card: make(TEXTS.checking, []) };
    case 'syncing':
      return { rows, card: make(TEXTS.syncing, []) };
    case 'creating':
      return { rows, card: make(TEXTS.creating, []) };
    case 'create-failed':
      return { rows, card: make(TEXTS.createFailed, [button('Повторить', ACTION.CHECK, 'primary'), button('Указать свою таблицу', ACTION.CHOOSE)]) };
    case 'conflict': {
      const card = make(TEXTS.conflict, [button('Таблица из аккаунта', ACTION.USE_DRIVE, 'primary', Boolean(state.saving)), button('Таблица этого браузера', ACTION.USE_LOCAL, 'secondary', Boolean(state.saving))]);
      return { rows, card: { ...card, form: state.problem ? { hidden: true, error: CHOOSE_ERRORS[state.problem] ?? '' } : null } };
    }
    case 'ready': {
      const card = state.created ? TEXTS.created : state.initialized ? TEXTS.initialized : TEXTS.ready;
      return { rows, card: make(card, [CHECK_AGAIN, CHANGE_SHEET], [], `${card.text}${note}`) };
    }
    case 'choose': {
      const buttons = [button('Сохранить', ACTION.SAVE, 'primary', Boolean(state.saving))];
      if (state.cancellable) buttons.push(button('Отмена', ACTION.CANCEL_CHOOSE));
      if (state.stored) buttons.push(button('Забыть ссылку на этом устройстве', ACTION.FORGET));
      const form = { ...CHOOSE_FIELD, value: state.draft ?? '', error: CHOOSE_ERRORS[state.problem] ?? '' };
      const card = state.driveOn ? TEXTS.chooseDrive : TEXTS.choose;
      return { rows, card: make(card, buttons, [], `${card.text}${state.driveOn ? '' : note}`, form) };
    }
    case 'not-prepared':
      return { rows, card: make(TEXTS.notPrepared, [button('Подготовить таблицу', ACTION.PREPARE, 'primary'), CHECK_AGAIN]) };
    case 'confirm': {
      const title = state.inspection?.title;
      const text = `${title ? `Таблица «${title}». ` : ''}${TEXTS.confirm.text}`;
      const items = buildPlan(state.inspection).map((step) => ({ name: step.name, note: step.note, headers: step.headers }));
      return { rows, card: make(TEXTS.confirm, [button('Отмена', ACTION.CANCEL), button('Создать листы', ACTION.CONFIRM, 'primary')], items, text) };
    }
    case 'initializing':
      return { rows, card: make(TEXTS.initializing, []) };
    case 'mismatch': {
      const items = (state.problems ?? []).map((line) => ({ name: line }));
      return { rows, card: make(TEXTS.mismatch, [CHECK_AGAIN], items) };
    }
    case 'error': {
      const kind = ERROR_CARDS[state.error?.kind] ? state.error.kind : 'temporary';
      const [card, buttons] = ERROR_CARDS[kind];
      const note = state.error?.afterWrite && !ALWAYS_AFTER_WRITE.has(kind) ? AFTER_WRITE_NOTE : '';
      return { rows, card: make(card, buttons, [], `${card.text}${note}`) };
    }
    default:
      return { rows, card: null };
  }
}

// ---------- контроллер ----------

/** По умолчанию: убрать ID из этого браузера и перезагрузить страницу. */
function defaultOnSpreadsheetForgotten() {
  if (!clearStoredSpreadsheetId()) return false;
  globalThis.location?.reload();
  return true;
}

/** По умолчанию: сохранить ID в этом браузере и перезагрузить страницу, чтобы все разделы взяли новую таблицу. */
function defaultOnSpreadsheetSaved(id) {
  if (!storeSpreadsheetId(id)) return false;
  globalThis.location?.reload();
  return true;
}

function defaultCreateApi({ auth, config }) {
  if (typeof auth?.getAccessToken !== 'function') throw new TypeError('auth без getAccessToken');
  return createSheetsApi({
    spreadsheetId: config.SPREADSHEET_ID,
    getAccessToken: () => auth.getAccessToken(), // токен уходит только в sheets-api; интерфейс его не читает
    fetchImpl: globalThis.fetch.bind(globalThis),
  });
}

/**
 * Состояния: idle | checking | ready | not-prepared | confirm | initializing | mismatch | error.
 * Запись в таблицу возможна только в confirmInit() и только из confirm.
 */
export function createSheetCheck({
  auth, config = resolveConfig(), createApi = defaultCreateApi, now = () => new Date(), onChange = () => {}, applicationVersion = '',
  onSpreadsheetSaved = defaultOnSpreadsheetSaved, onSpreadsheetForgotten = defaultOnSpreadsheetForgotten, isBusy = () => false,
  hasStoredSpreadsheet = () => readStoredSpreadsheetId() !== null, tableSync = null,
  rememberCreated = markTableCreated, takeCreatedNotice = takeTableCreatedNotice, storeLocal = storeSpreadsheetId,
} = {}) {
  if (!auth || typeof auth.getState !== 'function' || typeof auth.subscribe !== 'function') throw new TypeError('auth с getState() и subscribe() обязателен');
  let state = Object.freeze({ phase: 'idle', checkedAt: null });
  let generation = 0; // смена сессии/выход/остановка отменяют результаты запросов, начатых раньше
  let checkedAt = null;
  let api = null;
  let unsubscribe = null;
  let synced = false;      // W33: сверка с Google Диском выполняется один раз за открытие страницы
  let driveNote = null;
  const driveOn = () => Boolean(tableSync?.isDriveGranted?.());

  const set = (next) => { state = Object.freeze({ ...next, checkedAt, driveNote }); onChange(state); };
  const signedIn = () => auth.getState().status === 'signed_in';

  function getApi() {
    if (api) return api;
    if (typeof config?.SPREADSHEET_ID !== 'string' || !config.SPREADSHEET_ID.trim()) throw new TypeError('SPREADSHEET_ID не задан');
    api = createApi({ auth, config });
    return api;
  }

  function applyInspection(inspection, extra = {}) {
    const verdict = classifyInspection(inspection);
    set({ phase: verdict.phase, inspection, problems: verdict.problems, ...extra });
  }

  async function check() {
    if (state.phase === 'checking' || state.phase === 'initializing' || state.phase === 'syncing' || state.phase === 'creating') return;
    if (!signedIn()) { reset(); return; }
    const run = ++generation;
    let client;
    if (tableSync && !synced) {
      set({ phase: 'syncing' });
      let result;
      try { result = await tableSync.run(); } catch { result = { action: 'local', note: 'drive-error' }; }
      if (run !== generation) return;
      synced = true;
      driveNote = result?.note ?? null;
      if (result?.action === 'adopt') {
        // В браузере пусто, в аккаунте есть: запомнить и перезагрузить, чтобы все разделы взяли эту таблицу.
        if (!onSpreadsheetSaved(result.id)) set({ phase: 'choose', cancellable: false, driveOn: driveOn(), problem: 'storage' });
        return;
      }
      if (result?.action === 'conflict') { set({ phase: 'conflict', driveId: result.driveId, localId: result.localId }); return; }
      if (result?.action === 'none' && typeof tableSync.createTable === 'function') { await createNewTable(run); return; }
    }
    if (typeof config?.SPREADSHEET_ID !== 'string' || !config.SPREADSHEET_ID.trim()) { set({ phase: 'choose', cancellable: false, driveOn: driveOn() }); return; } // таблица на этом устройстве не выбрана
    try { client = getApi(); } catch { set({ phase: 'error', error: { kind: 'temporary', afterWrite: false } }); return; }
    set({ phase: 'checking' });
    try {
      const inspection = await client.inspectSpreadsheet();
      if (run !== generation) return;
      checkedAt = now();
      const created = takeCreatedNotice(config.SPREADSHEET_ID) === true;
      applyInspection(inspection, created ? { created: true } : {});
    } catch (error) {
      if (run !== generation) return;
      set({ phase: 'error', error: describeError(error) });
    }
  }

  /** Созданная таблица не должна потеряться (иначе следующий вход создаст ещё одну). */
  function keepLocal(id) {
    try { storeLocal(id); } catch { /* сохранит onSpreadsheetSaved или перенос при следующем входе */ }
  }

  /** W34: Диск прочитан, таблицы нет ни там, ни в браузере — создать новую со всеми листами. */
  async function createNewTable(run) {
    set({ phase: 'creating' });
    let result;
    try {
      result = await tableSync.createTable({ applicationVersion });
    } catch (error) {
      if (error?.stage === 'init' && error.spreadsheetId) keepLocal(error.spreadsheetId);
      if (run !== generation) return;
      if (error?.stage === 'init' && error.spreadsheetId) {
        // Таблица есть (и, скорее всего, записана на Диск): работаем с ней, подготовку листов можно повторить.
        if (!onSpreadsheetSaved(error.spreadsheetId)) set({ phase: 'choose', cancellable: false, driveOn: driveOn(), problem: 'storage' });
        return;
      }
      synced = false; // «Повторить» заново прочитает Диск: вдруг таблица всё-таки появилась
      set({ phase: 'create-failed' });
      return;
    }
    if (result?.action === 'created') keepLocal(result.id);
    if (run !== generation) return;
    const id = result?.action === 'created' ? result.id : result?.action === 'adopt' ? result.id : null;
    if (!id) { synced = false; set({ phase: 'idle' }); await check(); return; }
    if (result.action === 'created') rememberCreated(id);
    if (!onSpreadsheetSaved(id)) set({ phase: 'choose', cancellable: false, driveOn: driveOn(), problem: 'storage' });
  }

  /** Первый клик: показать план. Таблица не меняется. */
  function requestInit() {
    if (state.phase !== 'not-prepared') return false;
    set({ phase: 'confirm', inspection: state.inspection, problems: state.problems });
    return true;
  }

  function cancelInit() {
    if (state.phase !== 'confirm') return false;
    set({ phase: 'not-prepared', inspection: state.inspection, problems: state.problems });
    return true;
  }

  /** Второй, отдельный клик. Единственное место, где разрешена запись. */
  async function confirmInit() {
    if (state.phase !== 'confirm' || !signedIn()) return false;
    const run = generation;
    const inspection = state.inspection;
    set({ phase: 'initializing', inspection });
    try {
      const result = await getApi().initializeSheets({ confirmed: true, applicationVersion });
      if (run !== generation) return true;
      if (result?.status !== 'READY') throw Object.assign(new Error('init'), { code: 'SCHEMA_VERIFICATION_FAILED' });
      checkedAt = now();
      applyInspection(result.inspection ?? inspection, { initialized: true });
    } catch (error) {
      if (run !== generation) return true;
      set({ phase: 'error', error: describeError(error, { duringInit: true }) });
    }
    return true;
  }

  /** «Сменить таблицу»: показать поле для ссылки. Таблица не меняется. */
  function chooseSpreadsheet() {
    if (!['ready', 'error', 'mismatch', 'not-prepared', 'create-failed'].includes(state.phase)) return false;
    set({ phase: 'choose', cancellable: true, previous: state, stored: Boolean(hasStoredSpreadsheet()), driveOn: driveOn() });
    return true;
  }

  /** W33: на Диске и в браузере разные таблицы — взять таблицу из аккаунта. */
  function useDriveTable() {
    if (state.phase !== 'conflict' || state.saving) return false;
    if (isBusy()) { set({ ...state, problem: 'busy' }); return false; }
    if (!onSpreadsheetSaved(state.driveId)) { set({ ...state, problem: 'storage' }); return false; }
    return true;
  }

  /** W33: оставить таблицу этого браузера и запомнить её в аккаунте. */
  async function useLocalTable() {
    if (state.phase !== 'conflict' || state.saving) return false;
    const conflict = state;
    const run = generation;
    set({ ...conflict, saving: true, problem: null });
    try {
      await tableSync.save(conflict.localId);
    } catch {
      if (run === generation) set({ ...conflict, saving: false, problem: 'drive' });
      return false;
    }
    if (run !== generation) return false;
    set({ phase: 'idle' });
    await check();
    return true;
  }

  function cancelChoose() {
    if (state.phase !== 'choose' || !state.cancellable) return false;
    const { checkedAt: _ignored, ...previous } = state.previous;
    set(previous);
    return true;
  }

  /** Сохранить ссылку на этом устройстве. Неверная ссылка не сохраняется. */
  function saveSpreadsheet(text) {
    if (state.phase !== 'choose' || state.saving) return false;
    const id = parseSpreadsheetInput(text);
    const draft = typeof text === 'string' ? text : '';
    if (!id) { set({ ...state, draft, problem: 'invalid' }); return false; }
    if (isBusy()) { set({ ...state, draft, problem: 'busy' }); return false; }
    if (tableSync && driveOn()) {
      // W33: сначала в аккаунт (Диск), потом в браузер; без записи на Диск таблица не меняется.
      const choosing = state;
      const run = generation;
      set({ ...choosing, draft, saving: true, problem: null });
      return tableSync.save(id).then(() => {
        if (run !== generation) return false;
        if (!onSpreadsheetSaved(id)) { set({ ...choosing, draft, saving: false, problem: 'storage' }); return false; }
        return true;
      }, () => {
        if (run === generation) set({ ...choosing, draft, saving: false, problem: 'drive' });
        return false;
      });
    }
    if (!onSpreadsheetSaved(id)) { set({ ...state, draft, problem: 'storage' }); return false; }
    return true;
  }

  /** «Забыть ссылку на этом устройстве»: убрать сохранённый ID (таблица не меняется). */
  function forgetSpreadsheet() {
    if (state.phase !== 'choose' || !state.stored) return false;
    if (isBusy()) { set({ ...state, problem: 'busy' }); return false; }
    if (!onSpreadsheetForgotten()) { set({ ...state, problem: 'storage' }); return false; }
    return true;
  }

  function reset() {
    generation += 1;
    if (state.phase !== 'idle') set({ phase: 'idle' });
  }

  function onAuth(authState) {
    if (!unsubscribe) return; // подписчик мог получить событие из уже разосланного списка после stop()
    if (authState.status === 'signed_in') { if (state.phase === 'idle') check(); } else reset();
  }

  function start() {
    if (unsubscribe) return;
    unsubscribe = auth.subscribe(onAuth);
    onAuth(auth.getState());
  }

  function stop() {
    if (!unsubscribe) return;
    unsubscribe();
    unsubscribe = null;
    generation += 1;
  }

  return Object.freeze({ start, stop, check, requestInit, cancelInit, confirmInit, chooseSpreadsheet, cancelChoose, saveSpreadsheet, forgetSpreadsheet, useDriveTable, useLocalTable, getState: () => state });
}

// ---------- DOM ----------

/**
 * Подключает три строки статусов и карточку состояния к root. Возвращает { controller, destroy }.
 * onState(state) вызывается после каждой перерисовки.
 * Тексты выводятся как обычный текст (textContent), без разметки.
 */
export function mountSheetCheck({ root, auth, documentRef = globalThis.document, onState = () => {}, ...options } = {}) {
  if (!root || !auth) throw new TypeError('root и auth обязательны');
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const rowNodes = {};
  const rowsBox = make('div', 'sheet-rows');
  for (const [key, label] of [['table', 'Таблица'], ['structure', 'Структура'], ['checked', 'Последняя проверка']]) {
    const row = make('div', 'kv');
    rowNodes[key] = make('b');
    row.append(make('span', null, label), rowNodes[key]);
    rowsBox.append(row);
  }
  const slot = make('div', 'slot');
  root.append(rowsBox, slot);

  let destroyed = false;
  let controller = null;

  function onAction(action, field) {
    if (!controller || destroyed) return;
    if (action === ACTION.CHOOSE) { controller.chooseSpreadsheet(); return; }
    if (action === ACTION.CANCEL_CHOOSE) { controller.cancelChoose(); return; }
    if (action === ACTION.FORGET) { controller.forgetSpreadsheet(); return; }
    if (action === ACTION.USE_DRIVE) { controller.useDriveTable(); return; }
    if (action === ACTION.USE_LOCAL) { controller.useLocalTable(); return; }
    if (action === ACTION.SAVE) { controller.saveSpreadsheet(field?.value ?? ''); return; }
    if (action === ACTION.CHECK) controller.check();
    else if (action === ACTION.PREPARE) controller.requestInit();
    else if (action === ACTION.CANCEL) controller.cancelInit();
    else if (action === ACTION.CONFIRM) controller.confirmInit();
    else if (action === ACTION.SIGN_IN) auth.signIn().catch(() => {}); // сообщение об ошибке входа покажет карточка входа
  }

  /** Перерисовывает и сообщает состояние наружу (каркасу нужно знать, что таблица готова). */
  function render(state) {
    if (destroyed) return;
    draw(state);
    onState(state);
  }

  function draw(state) {
    const view = buildSheetView(state);
    rowNodes.table.textContent = view.rows.table;
    rowNodes.structure.textContent = view.rows.structure;
    rowNodes.checked.textContent = view.rows.checked;
    if (!view.card) { slot.replaceChildren(); return; }
    const card = make('article', view.card.tone ? `st ${view.card.tone}` : 'st');
    card.dataset.state = state.phase;
    card.setAttribute('role', 'status');
    card.setAttribute('aria-live', 'polite');
    const heading = make('h3');
    heading.append(createIcon(documentRef, view.card.icon), view.card.title);
    const parts = [make('div', 'tag', view.card.tag), heading, make('p', null, view.card.text)];
    if (view.card.items.length) {
      const list = make('ul', 'sheet-list');
      for (const item of view.card.items) {
        const li = make('li');
        li.append(make('b', null, item.name));
        if (item.note) li.append(` — ${item.note}`);
        if (item.headers) li.append(make('small', 'sheet-cols', item.headers.join(', ')));
        list.append(li);
      }
      parts.push(list);
    }
    let field = null;
    if (view.card.form?.hidden) {
      if (view.card.form.error) {
        const error = make('p', 'field-error', view.card.form.error);
        error.setAttribute('role', 'alert');
        parts.push(error);
      }
    } else if (view.card.form) {
      const label = make('label', 'sheet-field');
      field = make('input');
      field.type = 'url';
      field.name = 'spreadsheet';
      field.placeholder = view.card.form.placeholder;
      field.value = view.card.form.value;
      field.setAttribute('autocomplete', 'off');
      field.setAttribute('spellcheck', 'false');
      field.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault?.(); onAction(ACTION.SAVE, field); } });
      label.append(make('span', null, view.card.form.label), field);
      parts.push(label);
      if (view.card.form.error) {
        const error = make('p', 'field-error', view.card.form.error);
        error.setAttribute('role', 'alert');
        parts.push(error);
      }
    }
    if (view.card.buttons.length) {
      const buttons = make('div', 'btns');
      // Главная кнопка — крайняя справа: до неё ближе большому пальцу правой руки.
      for (const spec of [...view.card.buttons].sort((a, b) => (a.kind === 'primary') - (b.kind === 'primary'))) {
        const node = make('button', spec.kind, spec.label);
        node.type = 'button';
        node.disabled = spec.disabled;
        node.addEventListener('click', () => onAction(spec.action, field));
        buttons.append(node);
      }
      parts.push(buttons);
    }
    card.replaceChildren(...parts);
    slot.replaceChildren(card);
  }

  controller = createSheetCheck({ auth, onChange: render, ...options });
  render(controller.getState());
  controller.start();

  return Object.freeze({
    controller,
    destroy() {
      destroyed = true;
      controller.stop();
      rowsBox.remove?.();
      slot.remove?.();
    },
  });
}
