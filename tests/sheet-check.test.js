// Тесты ui/sheet-check.js (шаг Б): проверка доступа к таблице после входа, состояния, создание листов
// только после явного подтверждения. Работают через настоящий js/sheets-api.js поверх имитации Google Sheets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSheetsApi, SHEET_ORDER, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { startApp } from '../ui/app.js';
import { ACTION, buildPlan, buildSheetView, classifyInspection, createSheetCheck, describeError, formatTime, mountSheetCheck } from '../ui/sheet-check.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';
import { SECRET_SERVER_TEXT, SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const TOKEN = 'ya29.TEST-TOKEN-VALUE';
const CONFIG_OK = { CLIENT_ID: 'c.apps.googleusercontent.com', SPREADSHEET_ID, PAGES_URL: 'https://u.github.io' };
const NOW = new Date(2026, 11, 8, 10, 5, 9);
const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

function fakeAuth(status = 'signed_in') {
  let state = { status, expiresAt: null, scope: 'scope' };
  let token = status === 'signed_in' ? TOKEN : null;
  const listeners = new Set();
  const calls = { signIn: 0 };
  return {
    calls, listeners,
    getState: () => state,
    getAccessToken: () => token,
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn() { calls.signIn += 1; return Promise.resolve(state); },
    signOut() { this.set('signed_out'); return Promise.resolve({ revoked: true }); },
    setToken(value) { token = value; },
    emit(next) { state = { ...state, status: next }; for (const l of [...listeners]) l(state); }, // статус меняется, токен пока действует
    set(next) { state = { ...state, status: next }; token = next === 'signed_in' ? (token ?? TOKEN) : null; for (const l of [...listeners]) l(state); },
  };
}

/** Собирает: имитацию таблицы + auth + настоящий sheets-api + экран. prepare(server) выполняется до монтирования. */
function setup({ sheets = {}, status = 'signed_in', config = CONFIG_OK, timeoutMs = 1000, prepare = () => {}, prepareAuth = () => {}, onSpreadsheetSaved = () => true, onSpreadsheetForgotten = () => true, hasStoredSpreadsheet = () => false, isBusy = () => false } = {}) {
  const server = createFakeSheets(sheets);
  prepare(server);
  const auth = fakeAuth(status);
  prepareAuth(auth);
  const initializeCalls = [];
  const createApi = ({ auth: a }) => {
    const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => a.getAccessToken(), fetchImpl: server.fetchImpl, sleep: async () => {}, timeoutMs });
    return { ...api, initializeSheets: (options) => { initializeCalls.push(options); return api.initializeSheets(options); } };
  };
  const root = new FakeEl('div');
  const mounted = mountSheetCheck({ root, auth, config, createApi, now: () => NOW, documentRef: fakeDocument(), onSpreadsheetSaved, onSpreadsheetForgotten, hasStoredSpreadsheet, isBusy });
  const card = () => root.find((n) => n.tagName === 'article');
  const cardTitle = () => { const c = card(); return c ? textOf(c.find((n) => n.tagName === 'h3')) : null; };
  const cardText = () => { const c = card(); return c ? textOf(c) : ''; };
  const labels = () => { const c = card(); const box = c?.find((n) => hasClass(n, 'btns')); return box ? box.children.map((b) => b.textContent) : []; };
  const click = (label) => { const c = card(); const node = c.find((n) => n.tagName === 'button' && n.textContent === label); assert.ok(node, `нет кнопки «${label}»`); node.click(); };
  const field = () => card()?.find((n) => n.tagName === 'input') ?? null;
  const rows = () => Object.fromEntries(root.find((n) => hasClass(n, 'sheet-rows')).children.map((kv) => [kv.children[0].textContent, kv.children[1].textContent]));
  return { server, auth, root, mounted, controller: mounted.controller, initializeCalls, card, cardTitle, cardText, labels, click, rows, field };
}

const readyServer = () => ({ titles: SHEET_ORDER, grids: readyGrids() });
const partialServer = () => ({
  titles: ['Transactions', 'ChangeLog'],
  grids: { Transactions: [[...SHEET_SCHEMAS.Transactions]], ChangeLog: [[...SHEET_SCHEMAS.ChangeLog]] },
});
const assertNoWrites = (ctx, message) => assert.equal(ctx.server.writes().length, 0, message ?? 'таблица не должна меняться');

// ---------- модель: классификация, план, ошибки ----------

test('classifyInspection: готово / можно подготовить / нельзя трогать', () => {
  const sheet = (title) => ({ sheetId: 1, title, index: 0 });
  assert.equal(classifyInspection({ status: 'READY', sheets: [] }).phase, 'ready');
  assert.equal(classifyInspection({ status: 'EMPTY', sheets: [sheet('Лист1')], defaultSheet: 'Лист1' }).phase, 'not-prepared');
  assert.equal(classifyInspection({ status: 'PARTIAL', sheets: [sheet('Transactions')], missingSheets: ['ChangeLog'] }).phase, 'not-prepared');

  // стандартный лист рядом с другими: initializeSheets такое откажет, кнопку «Подготовить» не предлагаем
  const beside = classifyInspection({ status: 'PARTIAL', sheets: [sheet('Лист1'), sheet('Transactions')], extraSheets: [], populated: {} });
  assert.equal(beside.phase, 'mismatch');
  assert.match(beside.problems[0], /«Лист1» находится рядом с другими листами/);

  const extra = classifyInspection({ status: 'SCHEMA_MISMATCH', sheets: [sheet('Бюджет')], extraSheets: ['Бюджет'] });
  assert.deepEqual([extra.phase, extra.problems], ['mismatch', ['Лишние листы: Бюджет']]);
  const populated = classifyInspection({ status: 'SCHEMA_MISMATCH', sheets: [sheet('Лист1')], extraSheets: [], populated: { Лист1: true } });
  assert.deepEqual(populated.problems, ['Лист «Лист1» содержит данные или заголовки']);
  const headers = classifyInspection({ status: 'SCHEMA_MISMATCH', sheets: [], headerIssues: { Transactions: 'SCHEMA_MISMATCH' } });
  assert.deepEqual(headers.problems, ['Заголовки не совпадают с нужными: Transactions']);
  assert.deepEqual(classifyInspection({ status: 'SCHEMA_MISMATCH', sheets: [], orderMismatch: true }).problems, ['Порядок листов отличается от нужного']);
  assert.equal(classifyInspection({ status: 'SCHEMA_MISMATCH', sheets: [] }).problems.length, 1); // причина всегда названа
});

test('buildPlan: ровно 10 листов в нужном порядке, заголовки точные, «Лист1» переименовывается в Transactions', () => {
  const empty = buildPlan({ status: 'EMPTY', defaultSheet: 'Лист1', sheets: [{ title: 'Лист1' }], populated: {} });
  assert.deepEqual(empty.map((s) => s.name), [...SHEET_ORDER]);
  assert.equal(empty.length, 10);
  for (const step of empty) assert.deepEqual(step.headers, [...SHEET_SCHEMAS[step.name]]);
  assert.deepEqual([empty[0].action, empty[0].note], ['rename', '«Лист1» будет переименован в Transactions']);
  assert.ok(empty.slice(1).every((s) => s.action === 'create' && s.note === 'будет создан'));

  const partial = buildPlan({ status: 'PARTIAL', sheets: [{ title: 'Transactions' }, { title: 'ChangeLog' }], populated: { Transactions: true, ChangeLog: false } });
  assert.deepEqual(partial.slice(0, 3).map((s) => s.action), ['exists', 'headers', 'create']);
});

test('describeError: коды sheets-api -> виды ошибок; чужие ошибки не раскрываются', () => {
  const kind = (code, opts) => describeError({ code }, opts).kind;
  assert.equal(kind('ACCESS_DENIED'), 'denied');
  assert.equal(kind('SPREADSHEET_NOT_FOUND'), 'not-found');
  assert.equal(kind('AUTH_REQUIRED'), 'auth');
  assert.equal(kind('RATE_LIMITED'), 'rate-limit');
  for (const code of ['NETWORK_TIMEOUT_OR_ERROR', 'HTTP_ERROR', 'ЧТО-ТО-ДРУГОЕ', undefined]) assert.equal(kind(code), 'temporary');
  assert.equal(describeError(new Error('ya29.SECRET')).kind, 'temporary');
  assert.equal(describeError(null).kind, 'temporary');
  // во время создания листов
  const init = { duringInit: true };
  for (const code of ['UNKNOWN_WRITE_RESULT', 'APPEND_VERIFICATION_UNKNOWN', 'WRITE_RESULT_CONFLICT', 'APPEND_POST_WRITE_CONFLICT']) assert.equal(kind(code, init), 'init-unknown');
  assert.equal(kind('SCHEMA_MISMATCH', init), 'init-blocked');
  assert.equal(kind('HTTP_ERROR', init), 'init-failed');
  assert.equal(kind('SCHEMA_VERIFICATION_FAILED', init), 'init-failed');
  assert.deepEqual(describeError({ code: 'ACCESS_DENIED' }, init), { kind: 'denied', afterWrite: true });
  assert.equal(describeError({ code: 'ACCESS_DENIED' }).afterWrite, false);
});

test('formatTime: ЧЧ:ММ:СС, для пустого значения прочерк', () => {
  assert.equal(formatTime(NOW), '10:05:09');
  assert.equal(formatTime(null), '—');
  assert.equal(formatTime(new Date('x')), '—');
});

test('buildSheetView: тексты и кнопки каждого состояния', () => {
  const view = (state) => buildSheetView({ checkedAt: null, ...state });
  assert.equal(view({ phase: 'idle' }).card, null);
  assert.equal(view({ phase: 'checking' }).card.title, 'Проверяем таблицу');
  assert.deepEqual(view({ phase: 'checking' }).card.buttons, []);
  assert.equal(view({ phase: 'ready' }).card.title, 'Таблица подготовлена');
  assert.equal(view({ phase: 'ready', initialized: true }).card.title, 'Листы созданы');
  assert.deepEqual(view({ phase: 'ready' }).card.buttons.map((b) => b.label), ['Проверить снова', 'Сменить таблицу']);

  const notPrepared = view({ phase: 'not-prepared' }).card;
  assert.equal(notPrepared.title, 'Таблица доступна, но не подготовлена');
  assert.equal(notPrepared.tag, 'Таблица не подготовлена');
  assert.deepEqual(notPrepared.buttons.map((b) => [b.label, b.action]), [['Подготовить таблицу', ACTION.PREPARE], ['Проверить снова', ACTION.CHECK]]);
  // К3б: фраза макета «Сейчас таблица не изменена» убрана — карточка показывается и после сбоя создания листов.
  assert.equal(notPrepared.text, 'Перед первым импортом таблицу нужно подготовить. Подготовка изменит выбранную таблицу, поэтому начнётся только после вашего подтверждения.');
  assert.ok(!notPrepared.text.includes('не изменена'));

  const inspection = { status: 'EMPTY', title: 'Тест', defaultSheet: 'Лист1', sheets: [{ title: 'Лист1' }], populated: {} };
  const confirm = view({ phase: 'confirm', inspection }).card;
  assert.equal(confirm.title, 'Создать листы в таблице?');
  assert.match(confirm.text, /^Таблица «Тест»\./);
  assert.deepEqual(confirm.buttons.map((b) => [b.label, b.action]), [['Отмена', ACTION.CANCEL], ['Создать листы', ACTION.CONFIRM]]);
  assert.equal(confirm.items.length, 10);

  assert.equal(view({ phase: 'initializing' }).card.title, 'Создаём листы');
  assert.deepEqual(view({ phase: 'initializing' }).card.buttons, []);
  const mismatch = view({ phase: 'mismatch', problems: ['Лишние листы: A'] }).card;
  assert.equal(mismatch.title, 'Структура таблицы не подходит');
  assert.deepEqual(mismatch.buttons.map((b) => b.action), [ACTION.CHECK]); // создания нет
  assert.deepEqual(mismatch.items, [{ name: 'Лишние листы: A' }]);
});

test('buildSheetView: ошибки — 403 и 404 предлагают проверить права, остальные — свои тексты', () => {
  const card = (kind, afterWrite = false) => buildSheetView({ phase: 'error', error: { kind, afterWrite }, checkedAt: null }).card;
  assert.equal(card('denied').title, 'Нет доступа к Google Таблице');
  assert.equal(card('denied').tag, 'Нет доступа к таблице');
  assert.equal(card('denied').text, 'У этого аккаунта нет прав на выбранную таблицу. Войдите в другой аккаунт или попросите владельца таблицы дать вам доступ.');
  assert.deepEqual(card('denied').buttons.map((b) => [b.label, b.action]), [['Проверить снова', ACTION.CHECK], ['Сменить таблицу', ACTION.CHOOSE]]);
  assert.deepEqual(card('not-found').buttons.map((b) => b.action), [ACTION.CHECK, ACTION.CHOOSE]);
  assert.equal(card('not-found').title, 'Таблица не найдена');
  assert.match(card('not-found').text, /Проверьте права доступа/);
  assert.equal(card('auth').title, 'Сеанс Google истёк, войдите повторно');
  assert.deepEqual(card('auth').buttons.map((b) => [b.label, b.action]), [['Продолжить', ACTION.SIGN_IN]]);
  assert.equal(card('auth').tag, 'Нужен повторный вход');
  assert.equal(card('auth').text, 'Срок входа истёк. Чтобы продолжить, войдите в Google ещё раз.');
  assert.equal(card('rate-limit').title, 'Слишком много запросов');
  assert.equal(card('temporary').title, 'Не удалось связаться с Google Таблицами');
  assert.match(card('temporary').text, /Таблица не изменялась/);
  assert.equal(card('init-unknown').title, 'Создание листов могло выполниться частично');
  assert.equal(card('init-failed').title, 'Листы созданы не полностью');
  assert.equal(card('init-blocked').title, 'Создание листов остановлено');
  assert.equal(card('config').title, 'Не удалось связаться с Google Таблицами', 'вид «config» больше не используется (W27): неизвестный вид — общая временная ошибка');
  assert.equal(card('что-то-новое').title, 'Не удалось связаться с Google Таблицами'); // неизвестный вид -> безопасный текст
  // ошибка во время создания: чтение могло оставить часть листов
  assert.match(card('denied', true).text, /Часть листов могла быть уже создана/);
  assert.doesNotMatch(card('denied', false).text, /Часть листов/);
  const once = card('init-failed', true).text;
  assert.equal(once.split('Часть листов могла быть уже создана').length - 1, 0); // у init-* свой текст, без дублирования
});

test('buildSheetView: строки статусов «Таблица / Структура / Последняя проверка»', () => {
  const rows = (state) => buildSheetView({ checkedAt: NOW, ...state }).rows;
  assert.deepEqual(rows({ phase: 'idle' }), { table: 'Не проверена', structure: '—', checked: '10:05:09' });
  assert.deepEqual(rows({ phase: 'checking' }), { table: 'Проверяется…', structure: '—', checked: '10:05:09' });
  assert.deepEqual([rows({ phase: 'ready' }).table, rows({ phase: 'ready' }).structure], ['Доступна', 'Готова']);
  for (const phase of ['not-prepared', 'confirm', 'initializing']) assert.deepEqual([rows({ phase }).table, rows({ phase }).structure], ['Доступна', 'Требует инициализации']);
  assert.deepEqual([rows({ phase: 'mismatch' }).table, rows({ phase: 'mismatch' }).structure], ['Доступна', 'Несовместима']);
  assert.equal(rows({ phase: 'error', error: { kind: 'denied' } }).table, 'Недоступна');
  assert.equal(rows({ phase: 'error', error: { kind: 'not-found' } }).table, 'Недоступна');
  assert.equal(rows({ phase: 'error', error: { kind: 'temporary' } }).table, 'Не удалось проверить');
  assert.equal(buildSheetView({ phase: 'idle', checkedAt: null }).rows.checked, '—');
});

test('в готовых текстах нет токена, текста ответа сервера и сообщений чужих ошибок', () => {
  const states = [{ phase: 'checking' }, { phase: 'ready' }, { phase: 'not-prepared' }, { phase: 'mismatch', problems: [] }];
  for (const kind of ['denied', 'not-found', 'auth', 'rate-limit', 'temporary', 'init-unknown', 'init-failed', 'init-blocked', 'config']) states.push({ phase: 'error', error: { kind, afterWrite: true } });
  const dump = JSON.stringify(states.map((s) => buildSheetView({ checkedAt: null, ...s })));
  assert.doesNotMatch(dump, /ya29|SECRET|Bearer|access_token/);
});

// ---------- состояния на живом sheets-api: каждое состояние ----------

test('состояние «вход не выполнен»: карточки нет, запросов к таблице нет', async () => {
  const ctx = setup({ status: 'signed_out', sheets: readyServer() });
  await settle();
  assert.equal(ctx.card(), null);
  assert.equal(ctx.server.log.length, 0);
  assert.deepEqual(ctx.rows(), { 'Таблица': 'Не проверена', 'Структура': '—', 'Последняя проверка': '—' });
  ctx.mounted.destroy();
});

test('состояние «проверяем»: пока запрос идёт, показано «Проверяем таблицу», кнопок нет', async () => {
  let release;
  const ctx = setup({ sheets: readyServer(), prepare: (server) => { release = server.hold('metadata'); } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Проверяем таблицу');
  assert.deepEqual(ctx.labels(), []);
  assert.equal(ctx.rows()['Таблица'], 'Проверяется…');
  release();
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
});

test('состояние «таблица готова»: чтение без записи, повторная проверка тоже ничего не пишет', async () => {
  const ctx = setup({ sheets: readyServer() });
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
  assert.deepEqual(ctx.labels(), ['Проверить снова', 'Сменить таблицу']);
  assert.deepEqual(ctx.rows(), { 'Таблица': 'Доступна', 'Структура': 'Готова', 'Последняя проверка': '10:05:09' });
  const reads = ctx.server.log.length;
  ctx.click('Проверить снова');
  await settle();
  assert.ok(ctx.server.log.length > reads, 'повторная проверка читает таблицу заново');
  assertNoWrites(ctx);
  assert.equal(ctx.initializeCalls.length, 0);
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
});

for (const defaultName of ['Лист1', 'Sheet1']) {
  test(`состояние «Таблица не подготовлена»: единственный пустой «${defaultName}», запись не выполнялась`, async () => {
    const ctx = setup({ sheets: { titles: [defaultName] } });
    const before = ctx.server.snapshot();
    await settle();
    assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
    assert.deepEqual(ctx.labels(), ['Проверить снова', 'Подготовить таблицу'], 'главная кнопка — крайняя справа');
    assert.deepEqual(ctx.rows(), { 'Таблица': 'Доступна', 'Структура': 'Требует инициализации', 'Последняя проверка': '10:05:09' });
    assert.equal(ctx.server.snapshot(), before, 'лист не переименован и не изменён');
    assertNoWrites(ctx);
    assert.equal(ctx.initializeCalls.length, 0);
  });
}

test('состояние «Таблица не подготовлена»: частично созданные листы', async () => {
  const ctx = setup({ sheets: partialServer() });
  const before = ctx.server.snapshot();
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
  assert.deepEqual(ctx.labels(), ['Проверить снова', 'Подготовить таблицу']);
  assert.equal(ctx.server.snapshot(), before);
  assertNoWrites(ctx);
});

test('подтверждение: «Подготовить таблицу» только показывает план из 10 листов, таблица не меняется', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  const before = ctx.server.snapshot();
  ctx.click('Подготовить таблицу');
  await settle();
  assert.equal(ctx.cardTitle(), 'Создать листы в таблице?');
  assert.match(ctx.cardText(), /Таблица «Тестовая таблица»\./);
  assert.deepEqual(ctx.labels(), ['Отмена', 'Создать листы']);
  const items = ctx.card().find((n) => n.tagName === 'ul').children;
  assert.equal(items.length, 10);
  items.forEach((li, index) => {
    const name = SHEET_ORDER[index];
    assert.equal(li.children[0].textContent, name);
    assert.equal(li.children.at(-1).textContent, SHEET_SCHEMAS[name].join(', '), `заголовки ${name}`);
  });
  assert.match(textOf(items[0]), /«Лист1» будет переименован в Transactions/);
  assert.match(textOf(items[1]), /будет создан/);
  assert.equal(ctx.server.snapshot(), before);
  assertNoWrites(ctx);
  assert.equal(ctx.initializeCalls.length, 0, 'initializeSheets не вызывался');
  assert.equal(ctx.rows()['Структура'], 'Требует инициализации');
});

test('«Отмена» возвращает к «Таблица не подготовлена», запись не выполняется; подтверждать нужно заново', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  ctx.click('Подготовить таблицу');
  ctx.click('Отмена');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
  assertNoWrites(ctx);
  assert.equal(await ctx.controller.confirmInit(), false, 'без нового шага «Подготовить» подтверждение не принимается');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
  assertNoWrites(ctx);
  assert.equal(ctx.initializeCalls.length, 0);
});

test('без подтверждения ничего не пишется: confirmInit() вне состояния «confirm» отклоняется в любом состоянии', async () => {
  for (const sheets of [{ titles: ['Лист1'] }, readyServer(), partialServer(), { titles: ['Лист1', 'Лишний'] }]) {
    const ctx = setup({ sheets });
    await settle();
    assert.equal(await ctx.controller.confirmInit(), false);
    assert.equal(ctx.initializeCalls.length, 0);
    assertNoWrites(ctx);
    ctx.mounted.destroy();
  }
  const idle = setup({ status: 'signed_out', sheets: { titles: ['Лист1'] } });
  assert.equal(await idle.controller.confirmInit(), false);
  assert.equal(idle.controller.requestInit(), false);
  assertNoWrites(idle);
});

test('сквозной инвариант: пока пользователь не нажал «Создать листы», запись в таблицу не отправлялась ни разу', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  const snapshot = ctx.server.snapshot();
  await settle();
  ctx.click('Подготовить таблицу'); await settle();
  ctx.click('Отмена'); await settle();
  ctx.click('Проверить снова'); await settle();
  ctx.click('Подготовить таблицу'); await settle();
  ctx.controller.check(); await settle(); // повторное чтение посреди подтверждения
  assert.equal(ctx.server.writes().length, 0);
  assert.equal(ctx.server.snapshot(), snapshot);
  assert.ok(ctx.server.log.every((entry) => entry.method === 'GET'), 'в журнале только GET');
  assert.equal(ctx.initializeCalls.length, 0);
});

test('подтверждение «Создать листы»: «Лист1» -> Transactions, 10 листов по порядку, заголовки, SchemaVersion; запись только после клика', async () => {
  let release;
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => { release = server.hold('structure'); } });
  await settle();
  ctx.click('Подготовить таблицу');
  await settle();
  assertNoWrites(ctx);
  ctx.click('Создать листы');
  await settle();
  // запрос на запись ушёл, но завис: идёт создание, повторного подтверждения нет
  assert.equal(ctx.cardTitle(), 'Создаём листы');
  assert.deepEqual(ctx.labels(), []);
  assert.equal(await ctx.controller.confirmInit(), false);
  assert.equal(ctx.initializeCalls.length, 1);
  assert.deepEqual(ctx.initializeCalls[0], { confirmed: true, applicationVersion: '' });
  release();
  await settle();

  assert.equal(ctx.cardTitle(), 'Листы созданы');
  assert.deepEqual(ctx.rows(), { 'Таблица': 'Доступна', 'Структура': 'Готова', 'Последняя проверка': '10:05:09' });
  const sheets = ctx.server.state.sheets;
  assert.deepEqual(sheets.map((s) => s.title), [...SHEET_ORDER]);
  assert.equal(sheets[0].id, 1, '«Лист1» переименован, а не создан заново');
  for (const sheet of sheets) assert.deepEqual(sheet.grid[0], [...SHEET_SCHEMAS[sheet.title]], `заголовки ${sheet.title}`);
  assert.equal(sheets.find((s) => s.title === 'Settings').grid[1][0], '1.3');
  assert.equal(ctx.initializeCalls.length, 1);
});

test('после создания повторная проверка ничего не добавляет: листы и заголовки не дублируются', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Листы созданы');
  const after = ctx.server.snapshot();
  const writes = ctx.server.writes().length;
  ctx.click('Проверить снова');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
  assert.equal(ctx.server.writes().length, writes);
  assert.equal(ctx.server.snapshot(), after);
});

test('состояние «структура несовместима»: лишний лист — создания нет, данные целы', async () => {
  const ctx = setup({ sheets: { titles: ['Бюджет 2026', 'Лист1'], grids: { 'Бюджет 2026': [['Месяц', 'Сумма'], ['янв', 1]] } } });
  const before = ctx.server.snapshot();
  await settle();
  assert.equal(ctx.cardTitle(), 'Структура таблицы не подходит');
  assert.match(ctx.cardText(), /Лишние листы: Бюджет 2026/);
  assert.deepEqual(ctx.labels(), ['Проверить снова']);
  assert.deepEqual(ctx.rows(), { 'Таблица': 'Доступна', 'Структура': 'Несовместима', 'Последняя проверка': '10:05:09' });
  assert.equal(ctx.controller.requestInit(), false);
  assert.equal(await ctx.controller.confirmInit(), false);
  assert.equal(ctx.server.snapshot(), before);
  assertNoWrites(ctx);
});

test('состояние «структура несовместима»: «Лист1» с данными не трогаем', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'], grids: { Лист1: [['заметка'], ['не удалять']] } } });
  const before = ctx.server.snapshot();
  await settle();
  assert.equal(ctx.cardTitle(), 'Структура таблицы не подходит');
  assert.match(ctx.cardText(), /Лист «Лист1» содержит данные или заголовки/);
  assert.ok(!ctx.labels().includes('Подготовить таблицу'));
  assert.equal(ctx.server.snapshot(), before);
  assertNoWrites(ctx);
  assert.equal(ctx.initializeCalls.length, 0);
});

test('состояние «структура несовместима»: чужие заголовки в листе Transactions', async () => {
  const ctx = setup({ sheets: { titles: ['Transactions'], grids: { Transactions: [['Дата', 'Сумма']] } } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Структура таблицы не подходит');
  assert.match(ctx.cardText(), /Заголовки не совпадают с нужными: Transactions/);
  assertNoWrites(ctx);
});

test('«Лист1» рядом с другими листами: кнопки «Подготовить» нет, запись невозможна (initializeSheets такое откажет)', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1', 'Transactions'], grids: { Transactions: [[...SHEET_SCHEMAS.Transactions]] } } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Структура таблицы не подходит');
  assert.match(ctx.cardText(), /«Лист1» находится рядом с другими листами/);
  assert.deepEqual(ctx.labels(), ['Проверить снова']);
  assertNoWrites(ctx);
});

test('контракт sheets-api: «Лист1» рядом с другими листами — inspect говорит PARTIAL, а initializeSheets такое отклоняет без записи', async () => {
  // Если этот тест упадёт, sheets-api изменился: пересмотреть classifyInspection() в ui/sheet-check.js.
  const server = createFakeSheets({ titles: ['Лист1', 'Transactions'], grids: { Transactions: [[...SHEET_SCHEMAS.Transactions]] } });
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => TOKEN, fetchImpl: server.fetchImpl, sleep: async () => {} });
  assert.equal((await api.inspectSpreadsheet()).status, 'PARTIAL');
  await assert.rejects(api.initializeSheets({ confirmed: true }), (error) => error.code === 'SCHEMA_MISMATCH');
  assert.equal(server.writes().length, 0);
});

for (const [status, title, row, hint] of [[403, 'Нет доступа к Google Таблице', 'Недоступна', /попросите владельца таблицы дать вам доступ/], [404, 'Таблица не найдена', 'Недоступна', /Проверьте права доступа/]]) {
  test(`состояние «${status}»: «${title}» с подсказкой, как получить доступ, запись не выполнялась`, async () => {
    const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', { status }) });
    await settle();
    assert.equal(ctx.cardTitle(), title);
    assert.match(ctx.cardText(), hint);
    assert.deepEqual(ctx.labels(), ['Проверить снова', 'Сменить таблицу']);
    assert.equal(ctx.rows()['Таблица'], row);
    assert.equal(ctx.rows()['Структура'], '—');
    assert.equal(ctx.rows()['Последняя проверка'], '—', 'проверка не удалась — времени успешной проверки нет');
    assertNoWrites(ctx);
    assert.doesNotMatch(ctx.cardText() + textOf(ctx.root), /SECRET|ya29/);
  });
}

test('403/404: после исправления прав «Проверить снова» перечитывает таблицу', async () => {
  const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', { status: 403 }) });
  await settle();
  assert.equal(ctx.cardTitle(), 'Нет доступа к Google Таблице');
  ctx.server.clearFaults();
  ctx.click('Проверить снова');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
  assert.equal(ctx.rows()['Последняя проверка'], '10:05:09');
});

test('состояние «401»: «Сеанс Google истёк, войдите повторно»; вход — только по кнопке; после входа таблица проверяется заново', async () => {
  const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', { status: 401 }) });
  await settle();
  assert.equal(ctx.cardTitle(), 'Сеанс Google истёк, войдите повторно');
  assert.deepEqual(ctx.labels(), ['Продолжить']);
  assert.equal(ctx.auth.calls.signIn, 0, 'сам вход не запускается');
  ctx.click('Продолжить');
  assert.equal(ctx.auth.calls.signIn, 1);
  // имитация нового входа: сначала «signing_in», потом «signed_in»
  ctx.server.clearFaults();
  ctx.auth.set('signing_in');
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
  assertNoWrites(ctx);
});

test('токен исчез при проверке (срок истёк): запрос к Google не уходит, показан повторный вход', async () => {
  const ctx = setup({ sheets: readyServer(), prepareAuth: (auth) => auth.setToken(null) }); // статус «вошли», а токена уже нет
  await settle();
  assert.equal(ctx.cardTitle(), 'Сеанс Google истёк, войдите повторно');
  assert.deepEqual(ctx.labels(), ['Продолжить']);
  assert.equal(ctx.server.log.length, 0);
});

test('состояние «429»: безопасное ожидание и повтор чтения, затем «Слишком много запросов»', async () => {
  const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', { status: 429 }) });
  await settle();
  assert.equal(ctx.cardTitle(), 'Слишком много запросов');
  assert.deepEqual(ctx.labels(), ['Проверить снова']);
  assert.equal(ctx.server.log.filter((entry) => entry.kind === 'metadata').length, 3, 'чтение повторено 3 раза');
  assertNoWrites(ctx);
});

for (const [name, fault] of [['5xx', { status: 503 }], ['сетевая ошибка', { network: true }]]) {
  test(`состояние «${name}» при чтении: «Не удалось связаться…», таблица не изменялась`, async () => {
    const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', fault) });
    await settle();
    assert.equal(ctx.cardTitle(), 'Не удалось связаться с Google Таблицами');
    assert.match(ctx.cardText(), /Таблица не изменялась/);
    assert.equal(ctx.rows()['Таблица'], 'Не удалось проверить');
    assertNoWrites(ctx);
    assert.doesNotMatch(textOf(ctx.root), /SECRET|ya29|503/);
  });
}

test('состояние «таймаут»: запрос завис — «Не удалось связаться…»', async () => {
  let release;
  const ctx = setup({ sheets: readyServer(), timeoutMs: 20, prepare: (server) => { release = server.hold('metadata'); } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  await settle();
  assert.equal(ctx.cardTitle(), 'Не удалось связаться с Google Таблицами');
  assertNoWrites(ctx);
  release();
});

test('W27: таблица на устройстве не выбрана — поле для ссылки, запросов нет, технических деталей нет', async () => {
  const ctx = setup({ sheets: readyServer(), config: { ...CONFIG_OK, SPREADSHEET_ID: '' } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Подключите Google Таблицу');
  assert.match(ctx.cardText(), /хранится только в этом браузере/);
  assert.doesNotMatch(ctx.cardText(), /Client ID|SPREADSHEET|config\.js|localStorage/);
  assert.deepEqual(ctx.labels(), ['Сохранить']); // отменить нечего: таблицы ещё нет
  assert.equal(ctx.field().type, 'url');
  assert.equal(ctx.rows()['Таблица'], 'Не выбрана');
  assert.equal(ctx.server.log.length, 0);
});

test('W27: заглушка REPLACE_WITH_… в config.js считается «таблица не выбрана»', async () => {
  const { resolveConfig } = await import('../js/spreadsheet-setting.js');
  const config = resolveConfig({ storage: null, config: { ...CONFIG_OK, SPREADSHEET_ID: 'REPLACE_WITH_SPREADSHEET_ID' } });
  const ctx = setup({ sheets: readyServer(), config });
  await settle();
  assert.equal(ctx.cardTitle(), 'Подключите Google Таблицу');
  assert.equal(ctx.server.log.length, 0);
});

test('W27: неверная ссылка не сохраняется и показывает подсказку; верная передаётся на сохранение как ID', async () => {
  const saved = [];
  const ctx = setup({ sheets: readyServer(), config: { ...CONFIG_OK, SPREADSHEET_ID: '' }, onSpreadsheetSaved: (id) => { saved.push(id); return true; } });
  await settle();
  ctx.field().value = 'https://example.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE/edit';
  ctx.click('Сохранить');
  assert.deepEqual(saved, []);
  assert.match(ctx.cardText(), /Это не похоже на ссылку на Google Таблицу/);
  assert.equal(ctx.field().value, 'https://example.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE/edit', 'введённое не теряется');
  ctx.field().value = '  https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE/edit#gid=0  ';
  ctx.click('Сохранить');
  assert.deepEqual(saved, ['1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE']);
  assert.equal(ctx.server.log.length, 0, 'сохранение ссылки само по себе не обращается к таблице');
});

test('W27: браузер не дал сохранить — понятная ошибка, ID не теряется молча', async () => {
  const ctx = setup({ sheets: readyServer(), config: { ...CONFIG_OK, SPREADSHEET_ID: '' }, onSpreadsheetSaved: () => false });
  await settle();
  ctx.field().value = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
  ctx.click('Сохранить');
  assert.match(ctx.cardText(), /Браузер не дал сохранить или убрать ссылку/);
  assert.equal(ctx.cardTitle(), 'Подключите Google Таблицу');
});

test('W27: «Сменить таблицу» на готовой таблице открывает поле, «Отмена» возвращает прежнее состояние без новых запросов', async () => {
  const ctx = setup({ sheets: readyServer() });
  await settle();
  const reads = ctx.server.log.length;
  ctx.click('Сменить таблицу');
  assert.equal(ctx.cardTitle(), 'Подключите Google Таблицу');
  assert.deepEqual(ctx.labels(), ['Отмена', 'Сохранить']);
  assert.equal(ctx.rows()['Таблица'], 'Доступна', 'пока новая не сохранена, строки описывают прежнюю таблицу');
  ctx.click('Отмена');
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
  assert.deepEqual(ctx.labels(), ['Проверить снова', 'Сменить таблицу']);
  assert.equal(ctx.server.log.length, reads);
  assertNoWrites(ctx);
});

test('W27: «Забыть ссылку на этом устройстве» есть только при сохранённой ссылке и не обращается к таблице', async () => {
  let forgotten = 0;
  const ctx = setup({ sheets: readyServer(), hasStoredSpreadsheet: () => true, onSpreadsheetForgotten: () => { forgotten += 1; return true; } });
  await settle();
  const reads = ctx.server.log.length;
  ctx.click('Сменить таблицу');
  assert.deepEqual(ctx.labels(), ['Отмена', 'Забыть ссылку на этом устройстве', 'Сохранить']);
  ctx.click('Забыть ссылку на этом устройстве');
  assert.equal(forgotten, 1);
  assert.equal(ctx.server.log.length, reads);
  assertNoWrites(ctx);

  const none = setup({ sheets: readyServer() });
  await settle();
  none.click('Сменить таблицу');
  assert.deepEqual(none.labels(), ['Отмена', 'Сохранить']);

  const failing = setup({ sheets: readyServer(), hasStoredSpreadsheet: () => true, onSpreadsheetForgotten: () => false });
  await settle();
  failing.click('Сменить таблицу');
  failing.click('Забыть ссылку на этом устройстве');
  assert.match(failing.cardText(), /Браузер не дал сохранить или убрать ссылку/);
});

test('W27: пока идёт запись импорта, новую ссылку не сохраняем и не забываем — введённое не теряется', async () => {
  let busy = true;
  const saved = [];
  let forgotten = 0;
  const ctx = setup({ sheets: readyServer(), isBusy: () => busy, hasStoredSpreadsheet: () => true, onSpreadsheetSaved: (id) => { saved.push(id); return true; }, onSpreadsheetForgotten: () => { forgotten += 1; return true; } });
  await settle();
  ctx.click('Сменить таблицу');
  ctx.field().value = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
  ctx.click('Сохранить');
  assert.match(ctx.cardText(), /Сейчас идёт запись импорта/);
  assert.equal(ctx.field().value, '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE');
  ctx.click('Забыть ссылку на этом устройстве');
  assert.deepEqual([saved.length, forgotten], [0, 0]);
  busy = false;
  ctx.click('Сохранить');
  assert.equal(saved.length, 1);
});

test('W27: по умолчанию ссылка сохраняется в localStorage и страница перезагружается', async () => {
  const data = new Map();
  let reloads = 0;
  const saved = { localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), location: Object.getOwnPropertyDescriptor(globalThis, 'location') };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) } });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { reload: () => { reloads += 1; } } });
  try {
    const server = createFakeSheets(readyServer());
    const root = new FakeEl('div');
    const auth = fakeAuth();
    const createApi = ({ auth: a }) => createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => a.getAccessToken(), fetchImpl: server.fetchImpl, sleep: async () => {} });
    const mounted = mountSheetCheck({ root, auth, config: { ...CONFIG_OK, SPREADSHEET_ID: '' }, createApi, now: () => NOW, documentRef: fakeDocument() });
    await settle();
    const article = () => root.find((n) => n.tagName === 'article');
    article().find((n) => n.tagName === 'input').value = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE/edit';
    article().find((n) => n.tagName === 'button' && n.textContent === 'Сохранить').click();
    assert.equal(data.get('pfa.spreadsheetId'), '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE');
    assert.equal(reloads, 1);
    assert.equal(server.log.length, 0);
    mounted.destroy();
  } finally {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});

test('W27: «Сменить таблицу» после 404 сохраняет новую ссылку', async () => {
  const saved = [];
  const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', { status: 404 }), onSpreadsheetSaved: (id) => { saved.push(id); return true; } });
  await settle();
  ctx.click('Сменить таблицу');
  ctx.field().value = 'https://docs.google.com/spreadsheets/u/1/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE/edit?usp=sharing';
  ctx.click('Сохранить');
  assert.deepEqual(saved, ['1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE']);
});

// ---------- ошибки во время создания листов ----------

test('сбой записи при создании (5xx): «могло выполниться частично», автоповтора нет; дальше — чтение и новое подтверждение, без дублей', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => server.fail('structure', { status: 503, times: 1 }) });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Создание листов могло выполниться частично');
  assert.deepEqual(ctx.labels(), ['Проверить таблицу']);
  assert.equal(ctx.server.writes().length, 1, 'запись не повторялась сама');
  assert.equal(ctx.initializeCalls.length, 1);
  assert.doesNotMatch(textOf(ctx.root), /SECRET|ya29|503/);

  ctx.click('Проверить таблицу'); // только чтение
  await settle();
  assert.equal(ctx.server.writes().length, 1);
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы'); // новое явное подтверждение
  await settle();
  assert.equal(ctx.cardTitle(), 'Листы созданы');
  assert.equal(ctx.initializeCalls.length, 2);
  assert.deepEqual(ctx.server.state.sheets.map((s) => s.title), [...SHEET_ORDER]);
});

test('сбой после создания листов, до заголовков: повторная подготовка дописывает заголовки без дублей листов', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => server.fail('headers', { status: 503, times: 1 }) });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Создание листов могло выполниться частично');
  assert.equal(ctx.server.state.sheets.length, 10, 'листы уже созданы, заголовков ещё нет');

  ctx.click('Проверить таблицу');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена', 'продолжение возможно');
  ctx.click('Подготовить таблицу');
  await settle();
  assert.match(textOf(ctx.card().find((n) => n.tagName === 'ul')), /лист пуст, будут записаны заголовки/);
  ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Листы созданы');
  const titles = ctx.server.state.sheets.map((s) => s.title);
  assert.deepEqual(titles, [...SHEET_ORDER]);
  assert.equal(new Set(titles).size, 10);
  for (const sheet of ctx.server.state.sheets) assert.deepEqual(sheet.grid[0], [...SHEET_SCHEMAS[sheet.title]]);
  assert.equal(ctx.server.state.sheets.find((s) => s.title === 'Settings').grid.length, 2, 'SchemaVersion записан один раз');
});

test('403 во время создания: «Нет доступа к Google Таблице» с пометкой, что часть листов могла быть создана', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => server.fail('structure', { status: 403 }) });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Нет доступа к Google Таблице');
  assert.match(ctx.cardText(), /Часть листов могла быть уже создана/);
  assert.match(ctx.cardText(), /попросите владельца таблицы дать вам доступ/);
});

test('таблица изменилась между показом плана и подтверждением: создание остановлено без записи', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  ctx.click('Подготовить таблицу');
  ctx.server.state.sheets.push({ id: 99, title: 'Левый лист', index: 1, grid: [] }); // кто-то добавил лист
  const before = ctx.server.snapshot();
  ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Создание листов остановлено');
  assert.equal(ctx.server.writes().length, 0);
  assert.equal(ctx.server.snapshot(), before);
  ctx.click('Проверить таблицу');
  await settle();
  assert.equal(ctx.cardTitle(), 'Структура таблицы не подходит');
  assert.match(ctx.cardText(), /Лишние листы: Левый лист/);
});

// ---------- сессия ----------

test('сессия истекла в окне подтверждения: подтверждение сбрасывается, после входа — снова чтение и «Подготовить»', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  ctx.click('Подготовить таблицу');
  assert.equal(ctx.cardTitle(), 'Создать листы в таблице?');
  ctx.auth.set('expired');
  assert.equal(ctx.card(), null);
  assert.equal(ctx.rows()['Таблица'], 'Не проверена');
  assert.equal(await ctx.controller.confirmInit(), false);
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена', 'подтверждение не пережило смену сессии');
  assertNoWrites(ctx);
  assert.equal(ctx.initializeCalls.length, 0);
});

test('ответ запроса, начатого до выхода, игнорируется', async () => {
  let release;
  const ctx = setup({ sheets: readyServer(), prepare: (server) => { release = server.hold('metadata'); } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Проверяем таблицу');
  ctx.auth.set('signed_out');
  release();
  await settle();
  assert.equal(ctx.card(), null);
  assert.equal(ctx.controller.getState().phase, 'idle');
});

test('выход во время создания: ответ не показывается, новые запросы не уходят; после входа читается реальное состояние', async () => {
  let release;
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => { release = server.hold('structure'); } });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.server.writes().length, 1, 'ушёл один запрос (переименование), он завис');
  ctx.auth.set('signed_out'); // токен пропал
  release();
  await settle();
  assert.equal(ctx.card(), null);
  assert.equal(ctx.controller.getState().phase, 'idle');
  assert.equal(ctx.server.writes().length, 1, 'после выхода продолжение создания не отправляет запросов');
  ctx.auth.set('signed_in');
  await settle();
  // уже отправленный запрос дошёл, остальное не создано: показано реальное состояние и снова нужно подтверждение
  assert.deepEqual(ctx.server.state.sheets.map((s) => s.title), ['Transactions']);
  assert.equal(ctx.cardTitle(), 'Таблица доступна, но не подготовлена');
  assert.equal(ctx.server.writes().length, 1);
});

test('повторный вход при ещё действующем токене: запоздавший ответ чтения игнорируется, потом таблица читается заново', async () => {
  let release;
  const ctx = setup({ sheets: readyServer(), prepare: (server) => { release = server.hold('metadata'); } });
  await settle();
  assert.equal(ctx.cardTitle(), 'Проверяем таблицу');
  ctx.auth.emit('signing_in'); // токен ещё действует, старый запрос дойдёт до конца
  release();
  await settle();
  assert.equal(ctx.controller.getState().phase, 'idle', 'ответ старого запроса не применён');
  assert.equal(ctx.card(), null);
  ctx.auth.emit('signed_in');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена');
});

test('повторный вход при ещё действующем токене: запоздавшая ошибка чтения тоже игнорируется', async () => {
  let release;
  const ctx = setup({ sheets: readyServer(), prepare: (server) => { server.fail('metadata', { status: 403 }); release = server.hold('metadata'); } });
  await settle();
  ctx.auth.emit('signing_in');
  release();
  await settle();
  assert.equal(ctx.controller.getState().phase, 'idle');
  assert.equal(ctx.card(), null);
});

test('повторный вход во время создания: итог старой попытки не показывается, после входа читается реальное состояние', async () => {
  let release;
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => { release = server.hold('structure'); } });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.equal(ctx.cardTitle(), 'Создаём листы');
  ctx.auth.emit('signing_in');
  release();
  await settle();
  assert.equal(ctx.controller.getState().phase, 'idle', 'итог старой попытки не применён');
  assert.equal(ctx.card(), null);
  ctx.auth.emit('signed_in');
  await settle();
  assert.equal(ctx.cardTitle(), 'Таблица подготовлена', 'запись дошла до конца, состояние прочитано заново');
});

test('повторный вход во время создания: запоздавшая ошибка создания не показывается', async () => {
  let release;
  const ctx = setup({ sheets: { titles: ['Лист1'] }, prepare: (server) => { server.fail('structure', { status: 503, times: 1 }); release = server.hold('structure'); } });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  ctx.auth.emit('signing_in');
  release();
  await settle();
  assert.equal(ctx.controller.getState().phase, 'idle');
  assert.equal(ctx.card(), null);
});

test('destroy(): подписки сняты, события после остановки ничего не запускают', async () => {
  const ctx = setup({ status: 'signed_out', sheets: readyServer() });
  assert.equal(ctx.auth.listeners.size, 1);
  ctx.mounted.destroy();
  assert.equal(ctx.auth.listeners.size, 0);
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.server.log.length, 0);
});

// ---------- безопасность вывода ----------

test('на экране нет токена и текста ответа сервера ни в одном состоянии ошибки', async () => {
  const faults = [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 429 }, { status: 500 }, { network: true }];
  for (const fault of faults) {
    const ctx = setup({ sheets: readyServer(), prepare: (server) => server.fail('metadata', fault) });
    await settle();
    const text = textOf(ctx.root);
    assert.doesNotMatch(text, /ya29|SECRET|LEAKED|TEST-TOKEN|Bearer/, JSON.stringify(fault));
    assert.ok(text.includes(' ') && !text.includes(SECRET_SERVER_TEXT));
    ctx.mounted.destroy();
  }
});

test('заголовок Authorization с токеном уходит только в запросы к Google Таблицам, а не в интерфейс', async () => {
  const ctx = setup({ sheets: { titles: ['Лист1'] } });
  await settle();
  ctx.click('Подготовить таблицу'); ctx.click('Создать листы');
  await settle();
  assert.ok(ctx.server.log.length > 0);
  assert.ok(ctx.server.log.every((entry) => entry.authorization === `Bearer ${TOKEN}`));
  assert.ok(ctx.server.log.every((entry) => entry.url.includes(`/spreadsheets/${SPREADSHEET_ID}`)), 'только таблица из конфигурации');
  assert.doesNotMatch(textOf(ctx.root), /ya29|TEST-TOKEN/);
});

test('по умолчанию используется fetch браузера, ID таблицы из конфигурации и токен из auth; до подтверждения только GET', async () => {
  const original = globalThis.fetch;
  const seen = [];
  const body = { spreadsheetId: 'cfg-id', properties: { title: 'T' }, sheets: [{ properties: { sheetId: 1, title: 'Лист1', index: 0 } }], valueRanges: [{ values: [] }] };
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return { ok: true, status: 200, async json() { return body; } }; };
  try {
    const auth = fakeAuth();
    const controller = createSheetCheck({ auth, config: { ...CONFIG_OK, SPREADSHEET_ID: 'cfg-id' }, now: () => NOW });
    controller.start();
    await settle();
    assert.equal(controller.getState().phase, 'not-prepared');
    assert.ok(seen.length >= 2);
    assert.ok(seen.every(({ url }) => url.includes('/spreadsheets/cfg-id')));
    assert.ok(seen.every(({ init }) => (init.method ?? 'GET') === 'GET' && init.headers.Authorization === `Bearer ${TOKEN}`));
    controller.stop();
  } finally {
    globalThis.fetch = original;
  }
});

test('исходник sheet-check.js: единственное место записи — initializeSheets({ confirmed: true }); нет хранилищ, разметки из строк, прямого fetch', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../ui/sheet-check.js', import.meta.url)), 'utf8');
  for (const forbidden of [/localStorage/, /sessionStorage/, /indexedDB/i, /document\.cookie/, /\bconsole\./, /\bfetch\s*\(/, /innerHTML/, /insertAdjacentHTML/, /access_token/, /ensureToken/, /Bearer/, /appendRowsBatch/, /updateRowOptimistic/]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
  const code = source.split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, '')).join('\n'); // без комментариев
  assert.equal((code.match(/initializeSheets\(/g) ?? []).length, 1, 'одно место вызова initializeSheets');
  assert.equal((code.match(/confirmed:\s*true/g) ?? []).length, 1, 'одно место с confirmed: true');
  assert.match(source, /async function confirmInit\(\)[\s\S]*?initializeSheets\(\{ confirmed: true/, 'вызов находится внутри confirmInit');
  assert.match(source, /if \(state\.phase !== 'confirm' \|\| !signedIn\(\)\) return false;/, 'confirmInit работает только из состояния confirm');
});

// ---------- в каркасе приложения ----------

function startShell({ sheets = { titles: ['Лист1'] }, status = 'signed_in' } = {}) {
  const server = createFakeSheets(sheets);
  const auth = fakeAuth(status);
  const createApi = ({ auth: a }) => createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => a.getAccessToken(), fetchImpl: server.fetchImpl, sleep: async () => {} });
  const root = new FakeEl('div');
  const app = startApp({ root, auth, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, sheetOptions: { createApi, now: () => NOW } });
  const byTitle = () => { const h = root.find((n) => n.tagName === 'article' && n.dataset?.state); return h ? textOf(h.find((n) => n.tagName === 'h3')) : null; };
  return { server, auth, root, app, byTitle };
}

test('каркас: после входа в «Подключение» проверяется таблица; «Таблица не подготовлена» видна, запись не выполнялась', async () => {
  const ctx = startShell();
  await settle();
  assert.equal(ctx.root.dataset.screen, 'shell');
  assert.equal(ctx.byTitle(), 'Таблица доступна, но не подготовлена');
  assert.match(textOf(ctx.root), /Таблица Доступна/);
  assert.match(textOf(ctx.root), /Структура Требует инициализации/);
  assert.match(textOf(ctx.root), /Последняя проверка 10:05:09/);
  assert.equal(ctx.server.writes().length, 0);
  ctx.app.stop();
});

test('каркас: до входа к таблице не обращаемся; вход -> проверка; выход (с подтверждением) -> экран входа и никаких запросов', async () => {
  const ctx = startShell({ status: 'signed_out' });
  await settle();
  assert.equal(ctx.root.dataset.screen, 'login');
  assert.equal(ctx.server.log.length, 0);
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.byTitle(), 'Таблица доступна, но не подготовлена');
  const requests = ctx.server.log.length;
  ctx.root.find((n) => hasClass(n, 'btn-exit')).click();
  ctx.root.find((n) => n.tagName === 'button' && n.textContent === 'Выйти').click();
  await settle();
  assert.equal(ctx.root.dataset.screen, 'login');
  assert.equal(ctx.server.log.length, requests);
  assert.equal(ctx.server.writes().length, 0);
  ctx.app.stop();
  assert.equal(ctx.auth.listeners.size, 0);
});

test('каркас: сессия истекла — каркас на месте, карточка таблицы убрана; после повторного входа таблица проверяется заново', async () => {
  const ctx = startShell({ sheets: readyServer() });
  await settle();
  assert.equal(ctx.byTitle(), 'Таблица подготовлена');
  ctx.auth.set('expired');
  assert.equal(ctx.root.dataset.screen, 'shell');
  assert.equal(ctx.byTitle(), null);
  assert.match(textOf(ctx.root), /Таблица Не проверена/);
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.byTitle(), 'Таблица подготовлена');
  assert.equal(ctx.server.writes().length, 0);
  ctx.app.stop();
});

test('каркас: полный путь «Лист1» -> подтверждение -> готово', async () => {
  const ctx = startShell();
  await settle();
  const press = (label) => ctx.root.find((n) => n.tagName === 'button' && n.textContent === label).click();
  press('Подготовить таблицу');
  await settle();
  assert.equal(ctx.byTitle(), 'Создать листы в таблице?');
  assert.equal(ctx.server.writes().length, 0);
  press('Создать листы');
  await settle();
  assert.equal(ctx.byTitle(), 'Листы созданы');
  assert.deepEqual(ctx.server.state.sheets.map((s) => s.title), [...SHEET_ORDER]);
  ctx.app.stop();
});
