// Тесты К1: каркас с разделами «Подключение», «Импорт», «Операции» (ui/app.js + js/sheets-link.js).
// Разделы доступны, когда таблица готова; «Операции» читают Transactions через связку; запись не подключена.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { nextTableReady, sectionFromHash, startApp, tableBanner } from '../ui/app.js';
import { mountSheetCheck } from '../ui/sheet-check.js';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_ORDER, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { mountImportSection } from '../ui/import-section.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };
const TOKEN = 'ya29.TEST-TOKEN-VALUE';

// ---------- заготовки ----------

const READY = { status: 'READY', title: 'T', sheets: [] };
const EMPTY = { status: 'EMPTY', title: 'T', defaultSheet: 'Лист1', sheets: [{ title: 'Лист1' }], populated: {} };
const MISMATCH = { status: 'SCHEMA_MISMATCH', title: 'T', sheets: [{ title: 'Бюджет' }], extraSheets: ['Бюджет'] };
const fail = (code) => Object.assign(new Error('x'), { code });

/** Клиент Sheets по сценарию: каждый inspectSpreadsheet() берёт следующий результат, последний повторяется. */
function scriptedApi(results) {
  const queue = [...results];
  const api = {
    inspectCalls: 0,
    initCalls: 0,
    async inspectSpreadsheet() {
      api.inspectCalls += 1;
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return next;
    },
    async initializeSheets() { api.initCalls += 1; throw new Error('запись не ожидается'); },
  };
  return api;
}

function fakeAuth(status = 'signed_out') {
  let state = { status, expiresAt: null, scope: 'scope' };
  let token = status === 'signed_in' ? TOKEN : null;
  const listeners = new Set();
  const auth = {
    listeners,
    getState: () => state,
    getAccessToken: () => token,
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn: () => Promise.resolve(state),
    signOut() { auth.set('signed_out'); return Promise.resolve({ revoked: true }); },
    set(next) { state = { ...state, status: next }; token = next === 'signed_in' ? TOKEN : null; for (const l of [...listeners]) l(state); },
  };
  return auth;
}

function fakeWindow(hash = '') {
  const listeners = new Set();
  const win = {
    location: { hash }, scrolls: 0, lastScroll: null, listeners,
    scrollTo(...args) { win.scrolls += 1; win.lastScroll = args; },
    addEventListener(type, fn) { if (type === 'hashchange') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'hashchange') listeners.delete(fn); },
    go(next) { win.location.hash = next; for (const fn of [...listeners]) fn(); },
  };
  return win;
}

/** Подставные разделы: помнят, с чем их создали, сколько раз перезагружены и уничтожены. */
function stubSections({ failImport = false } = {}) {
  const rec = { imports: [], operations: [] };
  const make = (list, name) => (args) => {
    const instance = { args, reloads: 0, destroyed: 0, reload() { instance.reloads += 1; }, destroy() { instance.destroyed += 1; } };
    list.push(instance);
    const marker = new FakeEl('section');
    marker.className = `stub-${name}`;
    args.root.append(marker);
    return instance;
  };
  rec.mountImport = failImport ? () => { throw new Error('сбой'); } : make(rec.imports, 'import');
  rec.mountOperations = make(rec.operations, 'operations');
  return rec;
}

function start({ results = [READY], hash = '', status = 'signed_in', onConfirm, sections = stubSections() } = {}) {
  const auth = fakeAuth(status === 'signed_in' ? 'signed_out' : status);
  const api = scriptedApi(results);
  const win = fakeWindow(hash);
  const loadTransactions = async () => ({ rows: [] });
  const link = { getApi: () => api, loadTransactions, ...(onConfirm ? { onConfirm } : {}) };
  const root = new FakeEl('div');
  const doc = fakeDocument();
  const app = startApp({
    root, auth, documentRef: doc, watchOptions: { setTimeoutFn: null }, link, windowRef: win,
    sections: { mountImport: sections.mountImport, mountOperations: sections.mountOperations },
  });
  if (status === 'signed_in') auth.set('signed_in');
  const main = () => root.find((n) => n.tagName === 'main');
  const ctx = {
    auth, api, win, root, app, doc, link, loadTransactions, sections,
    main,
    slots: () => ({ card: main().children[3], importSlot: main().children[4], operationsSlot: main().children[5] }),
    /** Ссылки каркаса, которые открываются только при готовой таблице. */
    gated: () => [byClass(root, 'hdr-import'), ctx.items()[1].find((n) => n.tagName === 'a')],
    open: () => ctx.gated().every((a) => a.attrs.href && !a.attrs['aria-disabled']),
    closed: () => ctx.gated().every((a) => !a.attrs.href && a.attrs['aria-disabled'] === 'true'),
    title: () => textOf(main().find((n) => n.tagName === 'h1')),
    items: () => root.find((n) => n.tagName === 'nav').find((n) => n.tagName === 'ul').children,
    labels: () => ctx.items().map((li) => textOf(li).split(' — ')[0].trim()),
    currentLabel: () => { const a = root.find((n) => n.tagName === 'a' && n.attrs['aria-current'] === 'page'); return a ? a.attrs['aria-label'] ?? textOf(a) : null; },
    press: (label) => root.find((n) => n.tagName === 'button' && n.textContent === label).click(),
  };
  return ctx;
}
const byClass = (root, name) => root.find((n) => hasClass(n, name));
const gearOf = (root) => root.find((n) => hasClass(n, 'round') && !hasClass(n, 'review-link'));

// ---------- чистые функции ----------

test('sectionFromHash: известные разделы, всё остальное — «Подключение»', () => {
  assert.equal(sectionFromHash('#home'), 'home');
  assert.equal(sectionFromHash('#import'), 'import');
  assert.equal(sectionFromHash('#operations'), 'operations');
  assert.equal(sectionFromHash('#connection'), 'connection');
  for (const value of ['', '#', '#banks', '#analytics', '#Import', '#import?x=1', '#/import', undefined, null, 5]) {
    assert.equal(sectionFromHash(value), 'connection', String(value));
  }
});

test('nextTableReady: «готово» запоминается; сбой повторной проверки не закрывает разделы; отказ закрывает', () => {
  const state = (phase, kind) => ({ phase, error: kind ? { kind } : undefined });
  assert.equal(nextTableReady(false, state('ready')), true);
  assert.equal(nextTableReady(true, state('ready')), true);
  for (const phase of ['idle', 'checking']) {
    assert.equal(nextTableReady(true, state(phase)), true, `${phase}: было готово`);
    assert.equal(nextTableReady(false, state(phase)), false, `${phase}: не было готово`);
  }
  for (const kind of ['auth', 'rate-limit', 'temporary']) {
    assert.equal(nextTableReady(true, state('error', kind)), true, kind);
    assert.equal(nextTableReady(false, state('error', kind)), false, kind);
  }
  for (const kind of ['denied', 'not-found', 'config', 'init-failed', 'init-unknown', 'init-blocked']) {
    assert.equal(nextTableReady(true, state('error', kind)), false, kind);
  }
  for (const phase of ['not-prepared', 'confirm', 'initializing', 'mismatch']) assert.equal(nextTableReady(true, state(phase)), false, phase);
  // W27: «Сменить таблицу» — пока новая не сохранена, разделы остаются (импорт и его предпросмотр не теряются).
  assert.equal(nextTableReady(true, { phase: 'choose', cancellable: true, previous: state('ready') }), true);
  assert.equal(nextTableReady(false, { phase: 'choose', cancellable: true, previous: state('error', 'denied') }), false);
  assert.equal(nextTableReady(true, { phase: 'choose', cancellable: false }), false, 'таблица не выбрана');
});

// ---------- навигация ----------

test('меню: Главная, Операции, Счета, Бюджеты — все ссылки', async () => {
  const ctx = start();
  await settle();
  assert.deepEqual(ctx.items().map((li) => textOf(li)), ['Главная', 'Операции', 'Счета', 'Бюджеты']);
  assert.deepEqual(ctx.items().map((li) => Boolean(li.find((n) => n.tagName === 'a'))), [true, true, true, true]);
  ctx.app.stop();
});

test('пока таблица не проверена: «Загрузить выписку» и «Операции» без адреса, «Настройки» открыты', () => {
  const ctx = start({ hash: '#import' });
  assert.ok(ctx.closed());
  for (const link of ctx.gated()) assert.match(link.attrs.title, /Станет доступно, когда таблица подготовлена/);
  assert.equal(ctx.currentLabel(), 'Настройки');
  assert.equal(ctx.title(), 'Настройки', 'адрес #import без готовой таблицы открывает «Настройки»');
  assert.equal(ctx.sections.imports.length, 0);
  ctx.app.stop();
});

for (const [name, result] of [['не подготовлена (пустой «Лист1»)', EMPTY], ['структура несовместима', MISMATCH], ['нет доступа (403)', fail('ACCESS_DENIED')], ['не найдена (404)', fail('SPREADSHEET_NOT_FOUND')], ['первая проверка не удалась (сеть)', fail('NETWORK_TIMEOUT_OR_ERROR')]]) {
  test(`таблица ${name}: разделы закрыты, ничего не подключено, запись не запускалась`, async () => {
    const ctx = start({ results: [result], hash: '#operations' });
    await settle();
    assert.ok(ctx.closed());
    assert.equal(ctx.title(), 'Настройки');
    assert.equal(ctx.sections.imports.length + ctx.sections.operations.length, 0);
    assert.equal(ctx.api.initCalls, 0);
    ctx.app.stop();
  });
}

test('таблица готова: шапка ведёт на #import и #settings, меню — на #operations; по адресу #connection открыты «Настройки», разделы ещё не созданы', async () => {
  const ctx = start({ hash: '#connection' });
  await settle();
  assert.deepEqual(ctx.gated().map((a) => a.attrs.href), ['#import', '#operations']);
  assert.equal(gearOf(ctx.root).attrs['aria-label'], 'Закрыть настройки');
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(ctx.sections.imports.length + ctx.sections.operations.length, 0, 'разделы создаются при первом открытии');
  ctx.app.stop();
});

test('ссылки каркаса не пересоздаются при переходах: фокус клавиатуры остаётся на нажатой', async () => {
  const ctx = start();
  await settle();
  const before = ctx.gated();
  ctx.win.go('#operations');
  ctx.win.go('#import');
  assert.deepEqual(ctx.gated().map((a, i) => a === before[i]), [true, true]);
  ctx.app.stop();
});

test('повторное нажатие на открытый раздел поднимает страницу вверх и не перезагружает список', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#operations');
  const link = ctx.gated()[1];
  const press = (extra = {}) => { const event = { prevented: false, preventDefault() { event.prevented = true; }, ...extra }; for (const fn of link.listeners.click) fn(event); return event.prevented; };
  const before = ctx.win.scrolls;
  assert.equal(press(), true);
  assert.deepEqual([ctx.win.scrolls, ctx.win.lastScroll], [before + 1, [{ top: 0, behavior: 'smooth' }]]);
  assert.equal(ctx.sections.operations[0].reloads, 0);
  ctx.win.matchMedia = () => ({ matches: true });
  press();
  assert.equal(ctx.win.lastScroll[0].behavior, 'auto', 'с «меньше движения» — без анимации');
  assert.equal(press({ ctrlKey: true }), false, 'Ctrl+нажатие открывает новую вкладку');
  ctx.win.go('#import');
  assert.equal(press(), false, 'из другого раздела — обычный переход');
  ctx.app.stop();
});

test('повторное нажатие на «Настройки» возвращает в раздел, откуда их открыли', async () => {
  const ctx = start();
  await settle();
  const gear = gearOf(ctx.root);
  const state = () => [gear.attrs.href, gear.attrs['aria-label'], gear.attrs['aria-current'], hasClass(gear, 'is-open')];
  ctx.win.go('#operations');
  assert.deepEqual(state(), ['#settings', 'Настройки', undefined, false]);
  ctx.win.go('#settings');
  assert.deepEqual(state(), ['#operations', 'Закрыть настройки', undefined, true]);
  ctx.win.go(gear.attrs.href);
  assert.deepEqual([ctx.title(), ...state()], ['Операции', '#settings', 'Настройки', undefined, false]);
  ctx.app.stop();
});

test('полоса «Нет связи с Google Таблицей»: видна в разделе, повторяет проверку и пропадает; в «Настройках» её нет', async () => {
  const ctx = start({ results: [READY, fail('NETWORK_TIMEOUT_OR_ERROR'), READY] });
  await settle();
  ctx.win.go('#import');
  assert.equal(byClass(ctx.root, 'banner'), null);
  ctx.auth.set('expired');
  ctx.auth.set('signed_in');
  await settle();
  assert.match(textOf(byClass(ctx.root, 'banner')), /Нет связи с Google Таблицей/);
  ctx.win.go('#settings');
  assert.equal(byClass(ctx.root, 'banner'), null, 'там же есть карточка таблицы');
  ctx.win.go('#import');
  const calls = ctx.api.inspectCalls;
  byClass(ctx.root, 'banner').find((n) => n.tagName === 'button').click();
  await settle();
  assert.equal(ctx.api.inspectCalls, calls + 1);
  assert.equal(byClass(ctx.root, 'banner'), null);
  ctx.app.stop();
});

test('tableBanner: лимит и две таблицы — свои тексты; истёкший вход и закрытые разделы — без полосы', () => {
  const error = (kind) => ({ phase: 'error', error: { kind } });
  assert.match(tableBanner(error('rate-limit'), true, 'import').title, /ограничил/);
  assert.deepEqual([tableBanner({ phase: 'conflict' }, true, 'operations').title, tableBanner({ phase: 'conflict' }, true, 'operations').retry], ['Найдены две таблицы', false]);
  assert.equal(tableBanner(error('auth'), true, 'import'), null);
  assert.equal(tableBanner(error('temporary'), false, 'import'), null);
  assert.equal(tableBanner({ phase: 'ready' }, true, 'import'), null);
});

test('W35, W63: без адреса раздела после готовой таблицы сразу открывается «Главная»; #settings ведёт в «Настройки»', async () => {
  const ctx = start();
  assert.equal(ctx.title(), 'Настройки', 'пока таблица проверяется — «Настройки»');
  await settle();
  assert.equal(ctx.title(), 'Главная');
  assert.equal(ctx.sections.imports.length, 0);
  ctx.win.go('#settings');
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(sectionFromHash('#settings'), 'connection');
  ctx.app.stop();
});

test('W35: в «Настройках» — ссылка на таблицу (только при готовой таблице) и кнопка выхода с подтверждением', async () => {
  const ctx = start({ hash: '#connection' });
  await settle();
  const card = ctx.root.find((n) => n.tagName === 'section' && textOf(n).includes('Вход на этом устройстве'));
  const button = card.find((n) => n.tagName === 'button' && textOf(n) === 'Выйти из аккаунта Google');
  assert.ok(button, 'кнопка выхода в «Настройках»');
  button.click();
  assert.match(textOf(ctx.root), /Вход будет удалён с этого устройства/);
  ctx.app.stop();
});

test('заголовок страницы: h1 — название раздела, под ним пояснение только у импорта; надзаголовка нет', async () => {
  const ctx = start({ hash: '#connection' });
  await settle();
  const head = byClass(ctx.root, 'page-head');
  const note = head.find((n) => n.tagName === 'p');
  assert.equal(byClass(head, 'eyebrow'), null);
  assert.deepEqual([ctx.title(), note.hidden], ['Настройки', true]);
  ctx.win.go('#import');
  assert.deepEqual([ctx.title(), note.hidden], ['Импорт выписки', false]);
  assert.match(textOf(note), /Пока вы не подтвердите запись, таблица не меняется/);
  ctx.app.stop();
});
// ---------- переключение разделов ----------

test('«Импорт»: заголовок, видимость, mountImport получает root и documentRef, без onConfirm (записи пока нет)', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#import');
  assert.equal(ctx.title(), 'Импорт выписки');
  assert.equal(ctx.currentLabel(), 'Загрузить выписку', 'раздел открывается кнопкой в шапке');
  const { card, importSlot, operationsSlot } = ctx.slots();
  assert.deepEqual([card.hidden, importSlot.hidden, operationsSlot.hidden], [true, false, true]);
  assert.equal(ctx.sections.imports.length, 1);
  const { args } = ctx.sections.imports[0];
  assert.equal(args.root, importSlot);
  assert.equal(args.documentRef, ctx.doc);
  assert.equal('onConfirm' in args, false);
  assert.equal(ctx.win.scrolls, 2, 'при смене раздела страница прокручивается вверх');
  ctx.app.stop();
});

test('«Импорт» с готовой записью: onConfirm связки получает те же аргументы и возвращает свой ответ', async () => {
  const answer = { importStatus: 'Completed', importedCount: 1, duplicateCount: 0 };
  const calls = [];
  const onConfirm = async (...args) => { calls.push(args); return answer; };
  const ctx = start({ onConfirm });
  await settle();
  ctx.win.go('#import');
  assert.equal(await ctx.sections.imports[0].args.onConfirm({ preview: 1 }), answer);
  assert.deepEqual(calls, [[{ preview: 1 }]]);
  ctx.app.stop();
});

test('«Операции»: mountOperations получает root, documentRef и loadTransactions из связки', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#operations');
  assert.equal(ctx.title(), 'Операции');
  const { card, importSlot, operationsSlot } = ctx.slots();
  assert.deepEqual([card.hidden, importSlot.hidden, operationsSlot.hidden], [true, true, false]);
  const { args } = ctx.sections.operations[0];
  assert.equal(args.root, operationsSlot);
  assert.equal(args.documentRef, ctx.doc);
  assert.equal(args.loadTransactions, ctx.loadTransactions);
  ctx.app.stop();
});

test('переходы: «Импорт» не пересоздаётся (черновик не теряется), «Операции» перечитываются при каждом открытии', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#import');
  ctx.win.go('#operations');
  ctx.win.go('#import');
  assert.equal(ctx.sections.imports.length, 1);
  assert.equal(ctx.sections.imports[0].destroyed, 0);
  assert.equal(ctx.sections.operations.length, 1);
  assert.equal(ctx.sections.operations[0].reloads, 0, 'первое открытие загружает при создании, не перезагружает');
  ctx.win.go('#operations');
  assert.equal(ctx.sections.operations[0].reloads, 1);
  ctx.win.go('#operations'); // тот же адрес: ничего не меняется
  assert.equal(ctx.sections.operations[0].reloads, 1);
  ctx.win.go('#import');
  ctx.win.go('#operations');
  assert.equal(ctx.sections.operations[0].reloads, 2);
  assert.equal(ctx.sections.operations.length, 1);
  assert.equal(ctx.sections.imports.length, 1);
  ctx.app.stop();
});

test('возврат в «Подключение» и неизвестный адрес открывают «Подключение»', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#import');
  ctx.win.go('#connection');
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(ctx.slots().card.hidden, false);
  ctx.win.go('#import');
  ctx.win.go('#banks');
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(ctx.sections.imports[0].destroyed, 0, 'уход из раздела не уничтожает его');
  ctx.app.stop();
});

test('адрес #operations, открытый до проверки таблицы, срабатывает, когда таблица становится готова', async () => {
  const ctx = start({ hash: '#operations' });
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(ctx.sections.operations.length, 0);
  await settle();
  assert.equal(ctx.title(), 'Операции');
  assert.equal(ctx.sections.operations.length, 1);
  ctx.app.stop();
});

// ---------- жизненный цикл ----------

test('таблица признана недоступной при повторной проверке: разделы уничтожены, навигация закрыта; снова готова — создаются заново', async () => {
  const ctx = start({ results: [READY, fail('ACCESS_DENIED'), READY] });
  await settle();
  ctx.win.go('#import');
  ctx.auth.set('expired');
  ctx.auth.set('signed_in'); // повторный вход -> повторная проверка -> 403
  await settle();
  assert.equal(ctx.sections.imports[0].destroyed, 1);
  assert.ok(ctx.closed());
  assert.equal(ctx.title(), 'Настройки');
  assert.equal(ctx.win.location.hash, '#import', 'адрес не переписывается');
  ctx.press('Проверить снова');
  await settle();
  assert.equal(ctx.title(), 'Импорт выписки');
  assert.equal(ctx.sections.imports.length, 2, 'после возвращения таблицы раздел создан заново');
  ctx.app.stop();
});

for (const [code, keeps] of [['NETWORK_TIMEOUT_OR_ERROR', true], ['HTTP_ERROR', true], ['RATE_LIMITED', true], ['AUTH_REQUIRED', true], ['ACCESS_DENIED', false], ['SPREADSHEET_NOT_FOUND', false]]) {
  test(`повторная проверка дала ${code}: разделы ${keeps ? 'остаются' : 'закрываются'}`, async () => {
    const ctx = start({ results: [READY, fail(code)] });
    await settle();
    ctx.win.go('#import');
    ctx.auth.set('expired');
    ctx.auth.set('signed_in');
    await settle();
    assert.equal(ctx.sections.imports[0].destroyed, keeps ? 0 : 1);
    assert.equal(ctx.open(), keeps);
    assert.equal(ctx.closed(), !keeps);
    assert.equal(ctx.title(), keeps ? 'Импорт выписки' : 'Настройки');
    ctx.app.stop();
  });
}

test('сессия истекла: каркас, раздел и несохранённая работа на месте; после повторного входа тот же экземпляр раздела', async () => {
  const ctx = start({ results: [READY, READY] });
  await settle();
  ctx.win.go('#import');
  const before = ctx.sections.imports[0];
  ctx.auth.set('expired');
  assert.ok(ctx.main().find((n) => n.dataset?.mode === 'relogin'), 'карточка повторного входа поверх');
  assert.equal(before.destroyed, 0);
  assert.equal(ctx.title(), 'Импорт выписки');
  assert.ok(ctx.open());
  ctx.auth.set('signed_in');
  await settle();
  assert.equal(ctx.sections.imports.length, 1);
  assert.equal(ctx.sections.imports[0], before);
  assert.equal(before.destroyed, 0);
  ctx.app.stop();
});

test('выход: экран входа, разделы уничтожены; новый вход — заново проверка, и разделы создаются только при готовой таблице', async () => {
  const ctx = start();
  await settle();
  ctx.win.go('#import');
  ctx.win.go('#operations');
  byClass(ctx.root, 'btn-exit').click();
  ctx.press('Выйти');
  await settle();
  assert.equal(ctx.root.dataset.screen, 'login');
  assert.equal(ctx.sections.imports[0].destroyed, 1);
  assert.equal(ctx.sections.operations[0].destroyed, 1);
  const checks = ctx.api.inspectCalls;
  ctx.auth.set('signed_in');
  assert.equal(ctx.sections.operations.length, 1, 'до проверки таблицы раздел не создаётся');
  await settle();
  assert.ok(ctx.api.inspectCalls > checks, 'таблица проверена заново');
  assert.equal(ctx.sections.operations.length, 2, 'адрес #operations сохранился и открылся, когда таблица стала готова');
  ctx.app.stop();
});

test('stop(): подписка на адрес снята, разделы уничтожены', async () => {
  const ctx = start();
  await settle();
  assert.equal(ctx.win.listeners.size, 1);
  ctx.win.go('#import');
  ctx.app.stop();
  assert.equal(ctx.win.listeners.size, 0);
  assert.equal(ctx.sections.imports[0].destroyed, 1);
  assert.equal(ctx.auth.listeners.size, 0);
});

test('сбой создания раздела не роняет каркас: на месте раздела короткое сообщение, навигация работает', async () => {
  const ctx = start({ sections: stubSections({ failImport: true }) });
  await settle();
  ctx.win.go('#import');
  assert.match(textOf(ctx.slots().importSlot), /Раздел не удалось открыть/);
  assert.equal(ctx.title(), 'Импорт выписки');
  ctx.win.go('#operations');
  assert.equal(ctx.title(), 'Операции');
  assert.equal(ctx.sections.operations.length, 1);
  assert.ok(ctx.open());
  ctx.app.stop();
});

test('подтверждение таблицы не пишет: за весь путь входа и переходов initializeSheets не вызывался', async () => {
  const ctx = start({ results: [EMPTY] });
  await settle();
  ctx.win.go('#import');
  ctx.win.go('#operations');
  ctx.win.go('#connection');
  assert.equal(ctx.api.initCalls, 0);
  ctx.app.stop();
});

// ---------- onState у проверки таблицы ----------

test('mountSheetCheck: onState получает каждое состояние после перерисовки и замолкает после destroy()', async () => {
  const phases = [];
  const auth = fakeAuth('signed_in');
  const root = new FakeEl('div');
  const mounted = mountSheetCheck({ root, auth, documentRef: fakeDocument(), createApi: () => scriptedApi([READY]), config: { SPREADSHEET_ID }, onState: (state) => phases.push(state.phase) });
  await settle();
  assert.deepEqual(phases, ['idle', 'checking', 'ready']);
  mounted.destroy();
  auth.set('expired');
  auth.set('signed_in');
  await settle();
  assert.deepEqual(phases, ['idle', 'checking', 'ready']);
});

// ---------- настоящие разделы на имитации таблицы ----------

/** Таблица готова и содержит две выдуманные операции. */
function readyServerWithRows() {
  const grids = readyGrids();
  const make = (values) => SHEET_SCHEMAS.Transactions.map((name) => values[name] ?? '');
  const base = { Bank: 'Kaspi', AccountID: 'acc-1', Currency: 'KZT', Status: 'Confirmed', CreatedAt: '2026-12-01T10:20:00.000Z', UpdatedAt: '2026-12-01T10:20:00.000Z', ImportID: 'imp-1' };
  grids.Transactions.push(make({ ...base, TransactionID: 'tx-1', Date: '2026-12-01', Time: '10:15:00', Description: 'Тестовая покупка', NormalizedDescription: 'тестовая покупка', Amount: 125000, Direction: 'Debit', Type: 'Expense', Fingerprint: 'fp-1' }));
  grids.Transactions.push(make({ ...base, TransactionID: 'tx-2', Date: '2026-12-02', Time: '09:00:00', Description: 'Тестовое поступление', NormalizedDescription: 'тестовое поступление', Amount: 50000, Direction: 'Credit', Type: 'Income', Fingerprint: 'fp-2' }));
  return createFakeSheets({ titles: SHEET_ORDER, grids });
}

function startReal(server, { hash = '' } = {}) {
  const auth = fakeAuth('signed_out');
  const win = fakeWindow(hash);
  let clients = 0;
  const link = createSheetsLink({ auth, config: { SPREADSHEET_ID }, fetchImpl: server.fetchImpl, createApi: (deps) => { clients += 1; return createSheetsApi({ ...deps, sleep: async () => {} }); } });
  const root = new FakeEl('div');
  const app = startApp({ root, auth, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, link, windowRef: win, sections: { mountImport: () => ({ destroy() {} }), mountOperations: mountOperationsSection } });
  auth.set('signed_in');
  return { auth, win, root, app, clientCount: () => clients };
}

test('сквозной путь: вход -> таблица готова -> «Операции» показывают строки из Transactions; один клиент, только чтение', async () => {
  const server = readyServerWithRows();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#operations');
  await settle();
  const text = textOf(ctx.root);
  assert.match(text, /Тестовая покупка/);
  assert.match(text, /Тестовое поступление/);
  assert.match(text, /Найдено операций: 2/);
  assert.equal(ctx.clientCount(), 1, 'проверка таблицы и список операций пользуются одним клиентом');
  assert.equal(server.writes().length, 0);
  assert.ok(server.log.every((entry) => entry.authorization === `Bearer ${TOKEN}`));
  assert.doesNotMatch(text, /ya29|Bearer/);
  ctx.app.stop();
});

test('«Операции» после сбоя чтения: состояние ошибки с «Повторить»; повтор читает заново', async () => {
  const server = readyServerWithRows();
  const ctx = startReal(server);
  await settle();
  server.fail('valuesGet', { status: 503, times: 1 });
  ctx.win.go('#operations');
  await settle();
  assert.match(textOf(ctx.root), /Не удалось загрузить операции/);
  const retry = ctx.root.find((n) => n.tagName === 'button' && n.textContent === 'Повторить');
  assert.ok(retry);
  server.clearFaults();
  retry.click();
  await settle();
  assert.match(textOf(ctx.root), /Тестовая покупка/);
  assert.equal(server.writes().length, 0);
  ctx.app.stop();
});

/** Минимальный DOM для настоящего ui/import-section.js (ему нужны appendChild, firstChild, querySelector). */
class DomEl extends FakeEl {
  get firstChild() { return this.children[0] ?? null; }
  appendChild(child) { this.append(child); return child; }
  removeChild(child) { child.remove(); return child; }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn); }
  querySelector() { return null; }
}

test('настоящий раздел «Импорт» встаёт в каркас: заголовок раздела на месте, кнопки подтверждения записи нет', async () => {
  const server = readyServerWithRows();
  const auth = fakeAuth('signed_out');
  const win = fakeWindow('#import');
  const link = createSheetsLink({ auth, config: { SPREADSHEET_ID }, fetchImpl: server.fetchImpl, createApi: (deps) => createSheetsApi({ ...deps, sleep: async () => {} }) });
  const doc = { createElement: (tag) => new DomEl(tag), createElementNS: (ns, tag) => new DomEl(tag), querySelector: () => null };
  const root = new DomEl('div');
  const app = startApp({ root, auth, documentRef: doc, watchOptions: { setTimeoutFn: null }, link, windowRef: win, sections: { mountImport: mountImportSection, mountOperations: mountOperationsSection } });
  auth.set('signed_in');
  await settle();
  assert.equal(root.find((n) => n.tagName === 'h1').textContent, 'Импорт выписки');
  assert.ok(root.find((n) => n.tagName === 'h2' && n.textContent === 'Выписка'), 'раздел «Импорт» отрисован');
  const text = textOf(root);
  const confirmButton = root.find((n) => n.tagName === 'button' && n.textContent === 'Записать в таблицу');
  assert.ok(confirmButton && confirmButton.disabled === true, 'пока записи нет, кнопка подтверждения отключена');
  assert.equal(server.writes().length, 0);
  app.stop();
});

// ---------- файлы ----------

test('index.html подключает css/operations.css после css/app.css; файл на месте', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
  const app = html.indexOf('href="./css/app.css"');
  const operations = html.indexOf('href="./css/operations.css"');
  assert.ok(app > 0 && operations > app);
  assert.ok(html.indexOf('href="./css/home.css"') > operations, 'цвета категорий для графиков — в operations.css');
  assert.ok(fs.existsSync(fileURLToPath(new URL('../css/home.css', import.meta.url))));
  assert.ok(html.indexOf('href="./css/budgets.css"') > html.indexOf('href="./css/home.css"'), 'полосы и строки месяцев — в home.css');
  assert.ok(fs.existsSync(fileURLToPath(new URL('../css/budgets.css', import.meta.url))));
  assert.ok(fs.existsSync(fileURLToPath(new URL('../css/operations.css', import.meta.url))));
});

test('ui/app.js не знает о токене, сети и хранилищах; связка с Google живёт только в js/', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../ui/app.js', import.meta.url)), 'utf8');
  for (const forbidden of [/localStorage/, /sessionStorage/, /indexedDB/i, /document\.cookie/, /\bconsole\./, /\bfetch\s*\(/, /innerHTML/, /insertAdjacentHTML/, /getAccessToken|ensureToken|access_token|Bearer/]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
  assert.match(source, /from '\.\.\/js\/sheets-link\.js'/);
});

// ---------- W18: возможные дубликаты на экране «Требуют проверки» (QUEUE-17) ----------

/** Таблица с tx-1, tx-2 и новой tx-3 (та же дата и сумма, что tx-1), записанной как возможный дубликат. */
function serverWithPossibleDuplicate() {
  const server = readyServerWithRows();
  const sheet = (name) => server.state.sheets.find((s) => s.title === name).grid;
  const make = (schema, values) => SHEET_SCHEMAS[schema].map((name) => values[name] ?? '');
  sheet('Transactions').push(make('Transactions', {
    TransactionID: 'tx-3', Bank: 'Kaspi', AccountID: 'acc-1', Currency: 'KZT', Status: 'Confirmed', ImportID: 'imp-2',
    CreatedAt: '2026-12-05T10:00:00.000Z', UpdatedAt: '2026-12-05T10:00:00.000Z', Date: '2026-12-01', Description: 'Другое описание',
    NormalizedDescription: 'другое описание', Amount: 125000, Direction: 'Debit', Type: 'Expense', Fingerprint: 'fp-3',
  }));
  sheet('ImportDuplicates').push(make('ImportDuplicates', {
    DuplicateCheckID: 'dup-1', ImportID: 'imp-2', DraftID: 'tx-3', ExistingTransactionID: 'tx-1', ExistingImportID: 'imp-1',
    MatchMethod: 'Composite', MatchScore: 0.6, Decision: 'Pending',
  }));
  for (const id of ['imp-1', 'imp-2']) sheet('ImportLog').push(make('ImportLog', { ImportID: id, ImportStatus: 'Completed', ImportedCount: 0, DuplicateCount: 0, ErrorCount: 0, WarningCount: 0 }));
  return { server, sheet };
}

const reviewCard = (root) => root.find((n) => String(n.className).includes('duplicates-review'));
const button = (root, text) => root.find((n) => n.tagName === 'button' && n.textContent === text);

test('W18: «Требуют проверки» показывают пару возможных дубликатов; «Дубликат» исключает новую операцию из списка', async () => {
  const { server, sheet } = serverWithPossibleDuplicate();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#review');
  await settle();
  const card = reviewCard(ctx.root);
  assert.equal(card.hidden, false);
  assert.match(textOf(card), /Ждут решения: 1/);
  assert.match(textOf(card).replace(/\u00A0/g, " "), /Новая 01\.12\.2026 −1 250,00 ₸ Другое описание/);
  assert.match(textOf(card).replace(/\u00A0/g, " "), /Уже была 01\.12\.2026 −1 250,00 ₸ Тестовая покупка/);
  assert.equal(byClass(ctx.root, 'review-link').hidden, false);
  button(ctx.root, 'Дубликат — исключить новую').click();
  await settle();
  const statusCol = SHEET_SCHEMAS.Transactions.indexOf('Status');
  assert.equal(sheet('Transactions')[3][statusCol], 'Archived');
  assert.equal(sheet('ImportDuplicates')[1][SHEET_SCHEMAS.ImportDuplicates.indexOf('Decision')], 'Duplicate');
  assert.equal(card.hidden, true);
  assert.doesNotMatch(textOf(ctx.root.find((n) => hasClass(n, 'review-section'))), /Другое описание/);
  ctx.win.go('#operations');
  await settle();
  assert.match(textOf(ctx.root), /Найдено операций: 2/);
  ctx.app.stop();
});

test('W18: «Не дубликат» оставляет обе операции и записывает только решение', async () => {
  const { server, sheet } = serverWithPossibleDuplicate();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#review');
  await settle();
  const before = JSON.stringify(sheet('Transactions'));
  button(ctx.root, 'Не дубликат').click();
  await settle();
  assert.equal(sheet('ImportDuplicates')[1][SHEET_SCHEMAS.ImportDuplicates.indexOf('Decision')], 'NotDuplicate');
  assert.equal(JSON.stringify(sheet('Transactions')), before);
  assert.equal(reviewCard(ctx.root).hidden, true);
  assert.match(textOf(ctx.root), /Другое описание/, 'расход без категории остаётся вопросом');
  assert.equal(server.writes().length, 1);
  ctx.app.stop();
});

test('W18: ошибка записи решения показывается у пары с кодом, кнопки снова доступны, таблица не меняется', async () => {
  const { server, sheet } = serverWithPossibleDuplicate();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#review');
  await settle();
  server.fail('update', { status: 403, times: 1 });
  button(ctx.root, 'Не дубликат').click();
  await settle();
  const card = reviewCard(ctx.root);
  assert.match(textOf(card), /Решение не сохранено\. Обновите список и повторите\. \(код: [A-Z_]+\)/);
  assert.equal(button(ctx.root, 'Не дубликат').disabled, false);
  assert.equal(sheet('ImportDuplicates')[1][SHEET_SCHEMAS.ImportDuplicates.indexOf('Decision')], 'Pending');
  assert.doesNotMatch(textOf(ctx.root), /SECRET-SERVER-TEXT|ya29/);
  ctx.app.stop();
});

test('W18: без пар Pending блок скрыт; каждый лист читается один раз', async () => {
  const server = readyServerWithRows();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#review');
  await settle();
  assert.equal(reviewCard(ctx.root).hidden, true);
  const reads = server.log.filter((e) => e.kind === 'valuesGet').map((e) => decodeURIComponent(e.url).match(/'?([A-Za-z]+)'?!/)?.[1]);
  assert.ok(reads.includes('ImportDuplicates'));
  assert.equal(reads.filter((name) => name === 'Transactions').length, 2, 'при входе и при открытии экрана, а не по разу на каждую часть');
  ctx.app.stop();
});

test('W18: двойной клик и перезагрузка списка во время записи не запускают второе решение', async () => {
  const { server, sheet } = serverWithPossibleDuplicate();
  const ctx = startReal(server);
  await settle();
  ctx.win.go('#review');
  await settle();
  const release = server.hold('update');
  const keep = button(ctx.root, 'Не дубликат');
  keep.click();
  keep.disabled = false; // как если бы браузер пропустил второй клик до перерисовки
  keep.click();
  await settle();
  ctx.win.go('#import');
  await settle();
  ctx.win.go('#review');
  await settle();
  const rebuilt = button(ctx.root, 'Не дубликат');
  assert.equal(rebuilt.disabled, true);
  assert.match(textOf(reviewCard(ctx.root)), /Сохраняем решение/);
  release();
  await settle();
  await settle();
  assert.equal(server.writes().filter((e) => e.kind === 'update').length, 1);
  assert.equal(sheet('ImportDuplicates')[1][SHEET_SCHEMAS.ImportDuplicates.indexOf('Decision')], 'NotDuplicate');
  assert.equal(reviewCard(ctx.root).hidden, true);
  ctx.app.stop();
});
