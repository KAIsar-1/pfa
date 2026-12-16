// Связка «сессия Google -> Google Sheets» для разделов каркаса (задача К1).
// ui/ не знает о токене и сети (это проверяют тесты), поэтому токен и fetch подключаются здесь,
// а разделы «Импорт» и «Операции» получают готовые функции: loadTransactions и onConfirm.
//
// - Клиент Sheets создаётся один раз и лениво (при первом обращении): им пользуются и проверка таблицы,
//   и список операций, и запись пачки, так что очередь записи у них общая.
// - Токен не копируется: клиент берёт его у auth перед каждым запросом (getAccessToken).
// - Запись идёт через commitImport из js/import-commit.js (по умолчанию). Явный commitImport: null
//   отключает запись: onConfirm не определён и кнопка подтверждения в разделе «Импорт» не включается.
import { createSheetsApi } from './sheets-api.js';
import { fetchAccountEmail } from './google-account.js';
import { createTableSync } from './table-sync.js';
import { commitImport as defaultCommitImport } from './import-commit.js';
import { loadPossibleDuplicates as loadPairs, resolvePossibleDuplicate } from './duplicate-review.js';
import { loadRecentImports as loadImports, cancelImport as cancelImportRun } from './import-cancel.js';
import { editTransactions } from './transaction-edit.js';
import { createCategory, seedCategories } from './categories.js';
import { addDepositEntry, addSpending, createCashAccount, createDepositAccount, moveToCash, moveToDeposit } from './cash-operations.js';
import { saveAccount } from './accounts.js';
import { saveBudgets } from './budgets.js';
import { rememberRule, saveRules } from './rules.js';
import { resolveConfig, readStoredSpreadsheetId, storeSpreadsheetId } from './spreadsheet-setting.js';

/**
 * @param {Object} deps
 * @param {{ getAccessToken: () => (string|null) }} deps.auth  источник токена (js/auth.js)
 * @param {Object} [deps.config]        { SPREADSHEET_ID }; по умолчанию ID таблицы этого устройства (js/spreadsheet-setting.js)
 * @param {Function} [deps.fetchImpl]   по умолчанию fetch браузера
 * @param {Function} [deps.createApi]   по умолчанию createSheetsApi (для тестов)
 * @param {Function|null} [deps.commitImport]  ({ sheetsApi, preview, fileInfo, now }) => Promise<{ importId, importStatus, importedCount, duplicateCount }>;
 *   по умолчанию commitImport из js/import-commit.js, null отключает запись
 * @param {() => Date} [deps.now]       часы; commitImport получает Date, как confirmDrafts в js/import-queue.js
 */
export function createSheetsLink({
  auth, config = resolveConfig(), fetchImpl, createApi = createSheetsApi, commitImport = defaultCommitImport, now = () => new Date(),
  origin = globalThis.location?.origin,
} = {}) {
  if (!auth || typeof auth !== 'object') throw new TypeError('auth обязателен');
  let api = null;
  const readToken = () => auth.getAccessToken(); // единственное место чтения токена

  /** Клиент Sheets. Ошибки настройки выбрасываются здесь, при первом обращении, а не при создании связки. */
  function getApi() {
    if (api) return api;
    const spreadsheetId = config?.SPREADSHEET_ID;
    if (typeof spreadsheetId !== 'string' || !spreadsheetId.trim()) throw new TypeError('SPREADSHEET_ID не задан');
    if (typeof auth.getAccessToken !== 'function') throw new TypeError('auth.getAccessToken недоступен');
    const request = fetchImpl ?? globalThis.fetch?.bind(globalThis);
    if (typeof request !== 'function') throw new TypeError('fetch недоступен');
    api = createApi({ spreadsheetId, getAccessToken: readToken, fetchImpl: request });
    return api;
  }

  // QUEUE-19: после входа одни и те же листы нужны сразу «Главной» и «Требуют проверки». Чтение, которое уже идёт,
  // общее; готовый ответ не хранится. Запись обрывает общий доступ: после неё никто не получит строки, прочитанные до неё.
  const reading = new Map(); // лист -> идущее чтение
  function readShared(name) {
    if (reading.has(name)) return reading.get(name);
    const run = getApi().readSheet(name);
    reading.set(name, run);
    const done = () => { if (reading.get(name) === run) reading.delete(name); };
    run.then(done, done);
    return run;
  }
  const writing = (run) => async (...args) => {
    reading.clear();
    try { return await run(...args); } finally { reading.clear(); }
  };

  /** То же, что readSheet('Transactions'): { rows: [{ rowNumber, values }] }. Отклоняется, а не бросает синхронно. */
  const loadTransactions = async () => readShared('Transactions');

  const onConfirm = typeof commitImport === 'function'
    ? writing(({ preview, fileInfo }) => commitImport({ sheetsApi: getApi(), preview, fileInfo, now: now() }))
    : undefined;

  // QUEUE-17: всё для «Требуют проверки»; каждый лист читается один раз, хотя дубликатам нужны те же листы.
  async function loadReview() {
    const read = new Map();
    const readSheet = (name) => { if (!read.has(name)) read.set(name, readShared(name)); return read.get(name); };
    const [transactions, categories, events, imports, accounts] = await Promise.all(['Transactions', 'Categories', 'ChangeLog', 'ImportLog', 'Accounts', 'ImportDuplicates'].map(readSheet));
    const values = (sheet) => sheet.rows.map((row) => row.values);
    return { rows: transactions.rows, categories: values(categories), events: values(events), imports: values(imports), accounts: values(accounts), duplicates: await loadPairs({ readSheet }) };
  }
  // W17: решение по возможному дубликату.
  const resolveDuplicate = writing(({ duplicateCheckId, decision }) => resolvePossibleDuplicate({ sheetsApi: getApi(), duplicateCheckId, decision, now: now() }));

  // QUEUE-13: последние импорты и отмена импорта (раздел «Импорт»).
  const loadRecentImports = async () => loadImports(getApi());
  // Сверка цепочкой: строки ImportLog для остатка на начало из прошлой выписки.
  const loadImportLog = async () => (await getApi().readSheet('ImportLog')).rows.map((row) => row.values);
  const cancelImport = writing(({ importId }) => cancelImportRun({ sheetsApi: getApi(), importId, now: now() }));

  // QUEUE-16: правка операций (раздел «Операции»). load — то, что нужно кроме самих операций.
  const write = (run) => writing((options) => run({ ...options, sheetsApi: getApi(), now: options.now ?? now() }));
  const editor = Object.freeze({
    async load() {
      const read = async (name) => (await readShared(name)).rows.map((row) => row.values);
      const [categories, events, imports, accounts] = await Promise.all(['Categories', 'ChangeLog', 'ImportLog', 'Accounts'].map(read));
      return { categories, events, imports, accounts };
    },
    edit: write(editTransactions),
    // QUEUE-18: «Наличные» и карточка счёта
    addSpending: write(addSpending),
    createCashAccount: write(createCashAccount),
    moveToCash: write(moveToCash),
    // Депозиты без выписок
    createDepositAccount: write(createDepositAccount),
    addDepositEntry: write(addDepositEntry),
    moveToDeposit: write(moveToDeposit),
    saveAccount: write(saveAccount),
    // QUEUE-20: лимиты. Читаются отдельно: они нужны не всем разделам, и ошибка в листе Budgets не должна закрывать остальные.
    loadBudgets: async () => (await readShared('Budgets')).rows.map((row) => row.values),
    saveBudgets: write(saveBudgets),
    // Правила категорий и «Скачать данные» в «Настройках»: история и импорты там не нужны.
    loadRules: async () => (await readShared('Rules')).rows.map((row) => row.values),
    saveRules: write(saveRules),
    rememberRule: write(rememberRule),
    async loadLists() {
      const [categories, accounts] = await Promise.all(['Categories', 'Accounts'].map(async (name) => (await readShared(name)).rows.map((row) => row.values)));
      return { categories, accounts };
    },
    seedCategories: writing(() => seedCategories(getApi())),
    createCategory: writing((options) => createCategory(getApi(), options)),
  });

  // W32: адрес аккаунта для «Продолжить» без выбора аккаунта. Ошибки не пробрасываются.
  async function rememberAccount() {
    if (typeof auth.rememberAccount !== 'function') return false;
    const email = await fetchAccountEmail({ getAccessToken: readToken, fetchImpl: fetchImpl ?? globalThis.fetch?.bind(globalThis) });
    return email ? auth.rememberAccount(email) : false;
  }

  // W33: таблица этого аккаунта на этом сайте — Google Диск (папка приложения) и браузер.
  const tableSync = typeof auth.getState !== 'function' ? null : createTableSync({
    auth,
    getAccessToken: readToken,
    fetchImpl: (...args) => (fetchImpl ?? globalThis.fetch?.bind(globalThis))(...args),
    origin: typeof origin === 'string' ? origin : 'http://localhost',
    readLocal: () => readStoredSpreadsheetId() ?? config?.SPREADSHEET_ID ?? null, // заново при каждом вызове: соседняя вкладка могла сохранить
    storeLocal: (id) => storeSpreadsheetId(id),
  });

  return Object.freeze({ config, getApi, rememberAccount, tableSync, loadTransactions, onConfirm, loadReview, resolveDuplicate, loadRecentImports, loadImportLog, cancelImport, editor });
}
