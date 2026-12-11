// W33: ID таблицы в папке приложения на Google Диске; сверка Диска и браузера; вопрос при расхождении.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDriveSettings, parseSettings, DriveSettingsError, DRIVE_FILES_URL, DRIVE_UPLOAD_URL, SETTINGS_FILE_NAME } from '../js/drive-settings.js';
import { createTableSync } from '../js/table-sync.js';
import { createSheetCheck, buildSheetView, ACTION } from '../ui/sheet-check.js';

const TOKEN = 'ya29.DRIVE-TEST-TOKEN';
const SITE = 'https://owner.github.io';
const STAND = 'http://localhost:8000';
const ID_A = 'A'.repeat(44);
const ID_B = 'B'.repeat(44);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 30; i += 1) await tick(); };

/** Имитация Drive v3 для appDataFolder: list, get alt=media, multipart create, media PATCH. */
function fakeDrive({ files = [], fail = null, sheetAccess = true } = {}) {
  const store = files.map((file, index) => ({ id: file.id ?? `file${index}abcdefgh`, content: file.content }));
  const log = [];
  let created = 0;
  async function fetchImpl(url, init = {}) {
    const method = init.method ?? 'GET';
    log.push({ method, url, auth: init.headers?.Authorization });
    if (fail) {
      const outcome = fail({ method, url });
      if (outcome === 'throw') throw new TypeError('network');
      if (outcome) return { ok: false, status: outcome.status, json: async () => outcome.body ?? {} };
    }
    const u = new URL(url);
    if (method === 'GET' && u.href.startsWith('https://sheets.googleapis.com/v4/spreadsheets/')) {
      return sheetAccess ? { ok: true, status: 200, json: async () => ({}) } : { ok: false, status: 403, json: async () => ({}) };
    }
    if (method === 'GET' && u.href.startsWith(`${DRIVE_FILES_URL}?`)) {
      assert.equal(u.searchParams.get('spaces'), 'appDataFolder');
      return { ok: true, status: 200, json: async () => ({ files: store.map((f) => ({ id: f.id })) }) };
    }
    if (method === 'GET' && u.searchParams.get('alt') === 'media') {
      const id = decodeURIComponent(u.pathname.split('/').pop());
      const file = store.find((f) => f.id === id);
      return file ? { ok: true, status: 200, text: async () => file.content } : { ok: false, status: 404, json: async () => ({}) };
    }
    if (method === 'POST' && u.href.startsWith(`${DRIVE_UPLOAD_URL}?uploadType=multipart`)) {
      const parts = String(init.body).split(/\r\n\r\n/);
      const metadata = JSON.parse(parts[1].split('\r\n')[0]);
      assert.deepEqual(metadata.parents, ['appDataFolder']);
      assert.equal(metadata.name, SETTINGS_FILE_NAME);
      const content = parts[2].split('\r\n--')[0];
      created += 1;
      const id = `created${created}abcdefgh`;
      store.push({ id, content });
      return { ok: true, status: 200, json: async () => ({ id }) };
    }
    if (method === 'PATCH' && u.searchParams.get('uploadType') === 'media') {
      const id = decodeURIComponent(u.pathname.split('/').pop());
      const file = store.find((f) => f.id === id);
      file.content = String(init.body);
      return { ok: true, status: 200, json: async () => ({ id }) };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
  return { fetchImpl, store, log };
}
const settingsFile = (tables) => JSON.stringify({ version: 1, tables });
const driveFor = (server, origin = SITE, token = TOKEN) => createDriveSettings({ getAccessToken: () => token, fetchImpl: server.fetchImpl, origin, now: () => new Date('2026-12-11T10:00:00Z') });

test('W33: файла нет -> успешное чтение без таблицы; запись создаёт файл в appDataFolder', async () => {
  const server = fakeDrive();
  const drive = driveFor(server);
  assert.deepEqual((await drive.read()).spreadsheetId, null);
  assert.deepEqual(await drive.write(ID_A), { written: true, fileId: 'created1abcdefgh' });
  assert.deepEqual(JSON.parse(server.store[0].content), { version: 1, tables: { [SITE]: { spreadsheetId: ID_A, savedAt: '2026-12-11T10:00:00.000Z' } } });
  assert.equal((await drive.read()).spreadsheetId, ID_A);
  assert.ok(server.log.every((call) => call.auth === `Bearer ${TOKEN}`));
});

test('W33: запись по адресу сайта не трогает запись стенда; та же таблица не переписывается', async () => {
  const server = fakeDrive({ files: [{ content: settingsFile({ [STAND]: { spreadsheetId: ID_B, savedAt: 'x' } }) }] });
  await driveFor(server).write(ID_A);
  const tables = JSON.parse(server.store[0].content).tables;
  assert.equal(tables[STAND].spreadsheetId, ID_B);
  assert.equal(tables[SITE].spreadsheetId, ID_A);
  assert.equal((await driveFor(server, STAND).read()).spreadsheetId, ID_B);
  const patches = server.log.filter((c) => c.method === 'PATCH').length;
  assert.deepEqual(await driveFor(server).write(ID_A), { written: false, fileId: 'file0abcdefgh' });
  assert.equal(server.log.filter((c) => c.method === 'PATCH').length, patches);
});

test('W33: повреждённый файл -> invalid, и запись его не перезаписывает', async () => {
  for (const content of ['{', '[]', JSON.stringify({ version: 2, tables: {} })]) {
    const server = fakeDrive({ files: [{ content }] });
    await assert.rejects(driveFor(server).read(), (e) => e instanceof DriveSettingsError && e.kind === 'invalid');
    await assert.rejects(driveFor(server).write(ID_A), (e) => e.kind === 'invalid');
    assert.equal(server.store[0].content, content);
  }
  assert.deepEqual(parseSettings(settingsFile({ [SITE]: { spreadsheetId: 'short' } })).tables, {});
});

test('W33: ошибки Диска различаются; без токена запрос не уходит', async () => {
  const cases = [['throw', 'unavailable'], [{ status: 500 }, 'unavailable'], [{ status: 401 }, 'auth'], [{ status: 429 }, 'rate-limit'],
    [{ status: 403, body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } }, 'rate-limit'],
    [{ status: 403, body: { error: { errors: [{ reason: 'insufficientPermissions' }] } } }, 'denied']];
  for (const [outcome, kind] of cases) {
    const server = fakeDrive({ fail: () => outcome });
    await assert.rejects(driveFor(server).read(), (e) => e.kind === kind && !String(e.message).includes(TOKEN));
  }
  const server = fakeDrive();
  await assert.rejects(driveFor(server, SITE, null).read(), (e) => e.kind === 'auth');
  assert.equal(server.log.length, 0);
});

// ---------- сверка Диска и браузера ----------

function syncFor({ server, local = null, drive = true }) {
  const auth = { getState: () => ({ status: 'signed_in', drive }) };
  return createTableSync({ auth, getAccessToken: () => TOKEN, fetchImpl: server.fetchImpl, origin: SITE, readLocal: () => local });
}

test('W33: перенос — таблица браузера записывается на Диск, если там пусто', async () => {
  const server = fakeDrive();
  assert.deepEqual(await syncFor({ server, local: ID_A }).run(), { action: 'migrated' });
  assert.equal((await driveFor(server).read()).spreadsheetId, ID_A);
});

test('W33: совпадение, взять с Диска, расхождение, пусто везде', async () => {
  const withA = () => fakeDrive({ files: [{ content: settingsFile({ [SITE]: { spreadsheetId: ID_A } }) }] });
  assert.deepEqual(await syncFor({ server: withA(), local: ID_A }).run(), { action: 'local' });
  assert.deepEqual(await syncFor({ server: withA(), local: null }).run(), { action: 'adopt', id: ID_A });
  assert.deepEqual(await syncFor({ server: withA(), local: ID_B }).run(), { action: 'conflict', driveId: ID_A, localId: ID_B });
  assert.deepEqual(await syncFor({ server: fakeDrive(), local: null }).run(), { action: 'none' });
});

test('W33: Диск не прочитан или доступ не выдан -> ничего не создаётся и не переносится', async () => {
  const down = fakeDrive({ fail: () => ({ status: 503 }) });
  assert.deepEqual(await syncFor({ server: down, local: ID_A }).run(), { action: 'local', note: 'drive-error', error: 'unavailable' });
  assert.deepEqual(await syncFor({ server: down, local: null }).run(), { action: 'none-unknown', note: 'drive-error', error: 'unavailable' });
  assert.ok(down.log.every((c) => c.method === 'GET'));
  const off = fakeDrive();
  assert.deepEqual(await syncFor({ server: off, local: null, drive: false }).run(), { action: 'none-unknown', note: 'drive-off' });
  assert.equal(off.log.length, 0);
  const writeFails = fakeDrive({ fail: ({ method }) => (method === 'GET' ? null : { status: 500 }) });
  assert.deepEqual(await syncFor({ server: writeFails, local: ID_A }).run(), { action: 'local', note: 'drive-error', error: 'unavailable' });
});

// ---------- экран проверки таблицы ----------

function fakeAuth() {
  const listeners = new Set();
  return { getState: () => ({ status: 'signed_in', drive: true }), subscribe(l) { listeners.add(l); return () => listeners.delete(l); }, signIn: async () => {} };
}
function controllerWith({ result, saveFails = false, config = { SPREADSHEET_ID: ID_B }, driveOn = true } = {}) {
  const saved = [];
  const driveWrites = [];
  const states = [];
  const tableSync = {
    run: async () => result,
    save: async (id) => { if (saveFails) throw new DriveSettingsError('unavailable', 'x'); driveWrites.push(id); return { saved: true }; },
    isDriveGranted: () => driveOn,
  };
  const api = { inspectSpreadsheet: async () => ({ status: 'READY', sheets: [], populated: {} }) };
  const controller = createSheetCheck({
    auth: fakeAuth(), config, tableSync, createApi: () => api, onChange: (s) => states.push(s.phase),
    onSpreadsheetSaved: (id) => { saved.push(id); return true; },
  });
  return { controller, saved, driveWrites, states };
}

test('W33: в браузере пусто, на Диске есть -> таблица берётся из аккаунта без вопросов', async () => {
  const t = controllerWith({ result: { action: 'adopt', id: ID_A }, config: { SPREADSHEET_ID: '' } });
  t.controller.start();
  await settle();
  assert.deepEqual(t.saved, [ID_A]);
  assert.equal(t.states[0], 'syncing');
});

test('W33: расхождение -> вопрос; «Таблица из аккаунта» переключает, Диск не пишется', async () => {
  const t = controllerWith({ result: { action: 'conflict', driveId: ID_A, localId: ID_B } });
  t.controller.start();
  await settle();
  assert.equal(t.controller.getState().phase, 'conflict');
  const view = buildSheetView(t.controller.getState());
  assert.deepEqual(view.card.buttons.map((b) => b.action), [ACTION.USE_DRIVE, ACTION.USE_LOCAL]);
  assert.ok(!JSON.stringify(view).includes(ID_A) && !JSON.stringify(view).includes(ID_B), 'ID таблиц на экран не выводятся');
  assert.equal(t.controller.useDriveTable(), true);
  assert.deepEqual(t.saved, [ID_A]);
  assert.deepEqual(t.driveWrites, []);
});

test('W33: «Таблица этого браузера» запоминает её в аккаунте и продолжает проверку; сбой Диска оставляет вопрос', async () => {
  const t = controllerWith({ result: { action: 'conflict', driveId: ID_A, localId: ID_B } });
  t.controller.start();
  await settle();
  assert.equal(await t.controller.useLocalTable(), true);
  assert.deepEqual(t.driveWrites, [ID_B]);
  assert.equal(t.controller.getState().phase, 'ready');
  assert.deepEqual(t.saved, []);

  const f = controllerWith({ result: { action: 'conflict', driveId: ID_A, localId: ID_B }, saveFails: true });
  f.controller.start();
  await settle();
  assert.equal(await f.controller.useLocalTable(), false);
  assert.equal(f.controller.getState().phase, 'conflict');
  assert.equal(f.controller.getState().problem, 'drive');
  assert.match(buildSheetView(f.controller.getState()).card.form.error, /Google Диске/);
});

test('W33: Диск не прочитан -> проверка идёт по таблице браузера с пояснением', async () => {
  const t = controllerWith({ result: { action: 'local', note: 'drive-error' } });
  t.controller.start();
  await settle();
  assert.equal(t.controller.getState().phase, 'ready');
  assert.match(buildSheetView(t.controller.getState()).card.text, /Google Диска сейчас не загружены/);
});

test('W33: «Сменить таблицу» пишет новую таблицу сначала в аккаунт; при сбое Диска таблица не меняется', async () => {
  const t = controllerWith({ result: { action: 'local' } });
  t.controller.start();
  await settle();
  t.controller.chooseSpreadsheet();
  assert.equal(t.controller.getState().driveOn, true);
  assert.match(buildSheetView(t.controller.getState()).card.text, /запомнится в вашем аккаунте Google/);
  assert.equal(await t.controller.saveSpreadsheet(`https://docs.google.com/spreadsheets/d/${ID_A}/edit`), true);
  assert.deepEqual(t.driveWrites, [ID_A]);
  assert.deepEqual(t.saved, [ID_A]);

  const f = controllerWith({ result: { action: 'local' }, saveFails: true });
  f.controller.start();
  await settle();
  f.controller.chooseSpreadsheet();
  assert.equal(await f.controller.saveSpreadsheet(ID_A), false);
  assert.deepEqual(f.saved, []);
  assert.equal(f.controller.getState().problem, 'drive');
});

test('W33: drive-settings и table-sync не пишут в консоль и не трогают хранилища браузера', () => {
  for (const name of ['drive-settings.js', 'table-sync.js']) {
    const source = fs.readFileSync(fileURLToPath(new URL(`../js/${name}`, import.meta.url)), 'utf8');
    for (const forbidden of [/\bconsole\./, /localStorage/, /sessionStorage/, /document\.cookie/, /innerHTML/]) {
      assert.doesNotMatch(source, forbidden, `${name}: ${forbidden}`);
    }
  }
});

// ---------- W34: новая таблица, если её нет нигде ----------

import { SHEETS_CREATE_URL, NEW_TABLE_TITLE, TableCreateError } from '../js/table-sync.js';

/** Drive + создание таблицы: POST spreadsheets отдаёт новый ID. */
function driveAndSheets({ files = [], createFails = false, driveWriteFails = false } = {}) {
  const drive = fakeDrive({ files, fail: driveWriteFails ? ({ method }) => (method === 'GET' ? null : { status: 500 }) : null });
  const creates = [];
  async function fetchImpl(url, init = {}) {
    if (init.method === 'POST' && url.startsWith(`${SHEETS_CREATE_URL}?`)) {
      creates.push(JSON.parse(init.body));
      if (createFails) throw new TypeError('network');
      return { ok: true, status: 200, json: async () => ({ spreadsheetId: creates.length === 1 ? ID_A : ID_B }) };
    }
    return drive.fetchImpl(url, init);
  }
  return { fetchImpl, drive, creates };
}
/** Простая блокировка как navigator.locks: задачи идут по очереди. */
function fakeLocks() {
  let tail = Promise.resolve();
  return { request(name, options, fn) { const run = tail.then(() => fn()); tail = run.catch(() => {}); return run; } };
}
function creator(server, { initFails = false, locks = fakeLocks(), local = null } = {}) {
  const inits = [];
  const createApi = ({ spreadsheetId }) => ({
    initializeSheets: async (options) => { inits.push([spreadsheetId, options.confirmed]); if (initFails) throw new Error('init'); return { status: 'READY' }; },
  });
  const auth = { getState: () => ({ status: 'signed_in', drive: true }) };
  const sync = createTableSync({ auth, getAccessToken: () => TOKEN, fetchImpl: server.fetchImpl, origin: SITE, readLocal: () => local, locks, createApi });
  return { sync, inits };
}

test('W34: таблицы нет нигде -> создаётся «PFA — личные финансы», ID на Диск, затем подготовка листов', async () => {
  const server = driveAndSheets();
  const { sync, inits } = creator(server);
  assert.deepEqual(await sync.createTable({ applicationVersion: '1.1' }), { action: 'created', id: ID_A, driveSaved: true });
  assert.deepEqual(server.creates, [{ properties: { title: NEW_TABLE_TITLE } }]);
  assert.equal((await driveFor(server.drive).read()).spreadsheetId, ID_A);
  assert.deepEqual(inits, [[ID_A, true]]);
});

test('W34: две вкладки одновременно -> одна таблица; вторая берёт её с Диска', async () => {
  const server = driveAndSheets();
  const locks = fakeLocks();
  const first = creator(server, { locks });
  const second = creator(server, { locks });
  const [a, b] = await Promise.all([first.sync.createTable(), second.sync.createTable()]);
  assert.deepEqual(a, { action: 'created', id: ID_A, driveSaved: true });
  assert.deepEqual(b, { action: 'adopt', id: ID_A });
  assert.equal(server.creates.length, 1);
});

test('W34: таблица появилась до создания (на Диске есть или в браузере есть) -> ничего не создаётся', async () => {
  const onDrive = driveAndSheets({ files: [{ content: settingsFile({ [SITE]: { spreadsheetId: ID_B } }) }] });
  assert.deepEqual(await creator(onDrive).sync.createTable(), { action: 'adopt', id: ID_B });
  assert.equal(onDrive.creates.length, 0);
  const local = driveAndSheets();
  assert.deepEqual(await creator(local, { local: ID_B }).sync.createTable(), { action: 'migrated' });
  assert.equal(local.creates.length, 0);
});

test('W34: ошибка создания -> stage create, ничего не записано; сбой подготовки -> stage init с ID', async () => {
  const fails = driveAndSheets({ createFails: true });
  await assert.rejects(creator(fails).sync.createTable(), (e) => e instanceof TableCreateError && e.stage === 'create' && e.spreadsheetId === null);
  assert.ok(fails.drive.log.every((c) => c.method === 'GET'));
  const initFails = driveAndSheets();
  await assert.rejects(creator(initFails, { initFails: true }).sync.createTable(), (e) => e.stage === 'init' && e.spreadsheetId === ID_A && e.driveSaved === true);
  assert.equal((await driveFor(initFails.drive).read()).spreadsheetId, ID_A, 'ID записан до подготовки листов');
  const noDrive = driveAndSheets({ driveWriteFails: true });
  assert.deepEqual(await creator(noDrive).sync.createTable(), { action: 'created', id: ID_A, driveSaved: false });
});

test('W34: Диск не прочитан -> создание не начинается', async () => {
  const down = fakeDrive({ fail: () => ({ status: 503 }) });
  let posted = false;
  const fetchImpl = async (url, init) => { if (url.startsWith(SHEETS_CREATE_URL)) posted = true; return down.fetchImpl(url, init); };
  const auth = { getState: () => ({ status: 'signed_in', drive: true }) };
  const sync = createTableSync({ auth, getAccessToken: () => TOKEN, fetchImpl, origin: SITE, readLocal: () => null, locks: fakeLocks(), createApi: () => ({}) });
  assert.equal((await sync.createTable()).action, 'none-unknown');
  assert.equal(posted, false);
});

function creatingController({ createTable, result = { action: 'none' } }) {
  const saved = [];
  const created = [];
  const tableSync = { run: async () => result, save: async () => ({ saved: true }), isDriveGranted: () => true, createTable };
  const controller = createSheetCheck({
    auth: fakeAuth(), config: { SPREADSHEET_ID: '' }, tableSync, createApi: () => ({}),
    onSpreadsheetSaved: (id) => { saved.push(id); return true; }, rememberCreated: (id) => created.push(id), takeCreatedNotice: () => false,
  });
  return { controller, saved, created };
}

test('W34: экран — нет таблицы нигде -> «Создаём», затем таблица запоминается с отметкой о создании', async () => {
  const t = creatingController({ createTable: async () => ({ action: 'created', id: ID_A, driveSaved: true }) });
  t.controller.start();
  await settle();
  assert.deepEqual(t.saved, [ID_A]);
  assert.deepEqual(t.created, [ID_A]);
  assert.match(buildSheetView({ phase: 'creating' }).card.title, /Создаём/);
  assert.match(buildSheetView({ phase: 'ready', created: true }).card.text, /создана таблица «PFA — личные финансы»/);
});

test('W34: экран — Диск не прочитан -> поле для ссылки, создание не вызывается', async () => {
  let called = false;
  const t = creatingController({ result: { action: 'none-unknown', note: 'drive-error' }, createTable: async () => { called = true; } });
  t.controller.start();
  await settle();
  assert.equal(called, false);
  assert.equal(t.controller.getState().phase, 'choose');
});

test('W34: экран — сбой создания -> «Повторить» заново читает Диск; сбой подготовки -> таблица всё равно запоминается', async () => {
  let attempts = 0;
  const t = creatingController({ createTable: async () => { attempts += 1; if (attempts === 1) throw new TableCreateError('create', 'x'); return { action: 'created', id: ID_B, driveSaved: true }; } });
  t.controller.start();
  await settle();
  assert.equal(t.controller.getState().phase, 'create-failed');
  assert.deepEqual(buildSheetView(t.controller.getState()).card.buttons.map((b) => b.action), [ACTION.CHECK, ACTION.CHOOSE]);
  await t.controller.check();
  await settle();
  assert.deepEqual(t.saved, [ID_B]);

  const init = creatingController({ createTable: async () => { throw new TableCreateError('init', 'x', { spreadsheetId: ID_A, driveSaved: true }); } });
  init.controller.start();
  await settle();
  assert.deepEqual(init.saved, [ID_A]);
  assert.deepEqual(init.created, []);
});

// ---------- исправления по ревью QUEUE-14 ----------

import { createSessionStore, SESSION_KEY } from '../js/session-store.js';

test('ревью 3: таблица браузера без доступа у этого аккаунта на Диск не переносится', async () => {
  const server = fakeDrive({ sheetAccess: false });
  assert.deepEqual(await syncFor({ server, local: ID_A }).run(), { action: 'local', note: 'not-migrated' });
  assert.equal(server.log.filter((c) => c.method !== 'GET').length, 0);
});

test('ревью 1: внутри блокировки виден ID, сохранённый соседней вкладкой -> вторая таблица не создаётся', async () => {
  const server = driveAndSheets({ driveWriteFails: true });
  const locks = fakeLocks();
  let stored = null; // общий localStorage двух вкладок
  const auth = { getState: () => ({ status: 'signed_in', drive: true }) };
  const make = () => createTableSync({ auth, getAccessToken: () => TOKEN, fetchImpl: server.fetchImpl, origin: SITE, readLocal: () => stored, locks, storeLocal: (id) => { stored = id; },
    createApi: () => ({ initializeSheets: async () => ({ status: 'READY' }) }) });
  const first = make().createTable();
  const second = make().createTable();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.action, 'created');
  assert.notEqual(b.action, 'created');
  assert.equal(server.creates.length, 1);
});

test('ревью 6: явная смена таблицы заменяет повреждённый файл; перенос — нет', async () => {
  const server = fakeDrive({ files: [{ content: '{' }] });
  assert.equal((await syncFor({ server, local: ID_A }).run()).note, 'drive-error');
  assert.equal(server.store[0].content, '{');
  assert.deepEqual(await syncFor({ server, local: null }).save(ID_B), { saved: true });
  assert.equal(JSON.parse(server.store[0].content).tables[SITE].spreadsheetId, ID_B);
});

test('ревью 7: 403 с dailyLimitExceeded или quotaExceeded — это лимит, а не отказ', async () => {
  for (const reason of ['dailyLimitExceeded', 'quotaExceeded']) {
    const server = fakeDrive({ fail: () => ({ status: 403, body: { error: { errors: [{ reason }] } } }) });
    await assert.rejects(driveFor(server).read(), (e) => e.kind === 'rate-limit');
  }
});

test('ревью 5: отметка «истёк» не затирает новый токен соседней вкладки', () => {
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  const store = createSessionStore({ storage, windowRef: null });
  store.save({ token: 'new-token', expiresAt: 9e12, drive: true });
  assert.equal(store.markExpired('old-token'), false);
  assert.equal(store.load().token, 'new-token');
  assert.equal(store.markExpired('new-token'), true);
  assert.deepEqual(JSON.parse(map.get(SESSION_KEY)), { v: 1, expired: true });
});

test('ревью 4: созданная таблица запоминается в браузере, даже если вход сменился во время создания', async () => {
  const kept = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tableSync = { run: async () => ({ action: 'none' }), save: async () => ({}), isDriveGranted: () => true,
    createTable: async () => { await gate; return { action: 'created', id: ID_A, driveSaved: false }; } };
  const listeners = new Set();
  let status = 'signed_in';
  const auth = { getState: () => ({ status, drive: true }), subscribe(l) { listeners.add(l); return () => listeners.delete(l); }, signIn: async () => {} };
  const saved = [];
  const controller = createSheetCheck({ auth, config: { SPREADSHEET_ID: '' }, tableSync, createApi: () => ({}),
    onSpreadsheetSaved: (id) => { saved.push(id); return true; }, storeLocal: (id) => { kept.push(id); return true; }, rememberCreated: () => {}, takeCreatedNotice: () => false });
  controller.start();
  await settle();
  status = 'signed_out';
  for (const l of [...listeners]) l({ status });
  release();
  await settle();
  assert.deepEqual(kept, [ID_A]);
  assert.deepEqual(saved, [], 'страница не перезагружается после выхода');
});
