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
function fakeDrive({ files = [], fail = null } = {}) {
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
