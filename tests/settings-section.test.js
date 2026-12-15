// QUEUE-20 (W70–W72): «Правила категорий», «Скачать данные», правило из карточки операции и из «Требуют проверки» —
// через настоящую связку createSheetsLink и имитацию таблицы. Данные выдуманы, сети нет.
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { createSheetsLink } from '../js/sheets-link.js';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { STARTER_CATEGORIES } from '../js/categories.js';
import { toCsv, toXlsx } from '../js/export-file.js';
import { mountOperationsSection } from '../ui/operations-section.js';
import { mountReviewSection } from '../ui/review-section.js';
import { mountSettingsSection } from '../ui/settings-section.js';
import { FakeEl, fakeDocument, textOf, hasClass } from './fake-dom.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const CARD = 'KZ00TEST4417';
const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const tx = (id, date, amount, o = {}) => rowOf('Transactions', {
  TransactionID: id, Date: date, Time: '10:15:30', Bank: 'Kaspi', AccountID: CARD, Description: 'APTEKA 7', NormalizedDescription: 'apteka 7', Amount: Math.abs(amount), Currency: 'KZT',
  Direction: amount < 0 ? 'Debit' : 'Credit', Type: amount < 0 ? 'Expense' : 'Income', Fingerprint: 'f', ImportID: 'IMP', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...o,
});
const HALYK = { Bank: 'Halyk', AccountID: 'KZ00TEST8025' };
const ROWS = [
  tx('n1', '2026-11-05', -125050, { CategoryID: 'food', Description: '=1+1; "Лавка"', Comment: 'на ужин' }), tx('d1', '2026-12-02', -30000),
  tx('d2', '2026-12-03', 500000, { Description: 'Зарплата', CategoryID: 'salary', ...HALYK }), tx('t', '2026-12-06', -90000, { Type: 'Transfer', Description: 'Перевод' }), tx('x', '2026-12-06', -77000, { Status: 'Archived' }),
];
const rule = (RuleID, Pattern, CategoryID, o = {}) => rowOf('Rules', { RuleID, MatchType: 'Contains', Field: 'Description', Pattern, Direction: 'Debit', CategoryID, Priority: 10, IsActive: true, RequiresReview: false, UpdatedAt: T0, ...o });
const all = (node, predicate, acc = []) => { for (const child of node.children) { if (predicate(child)) acc.push(child); all(child, predicate, acc); } return acc; };
const byClass = (node, name) => all(node, (n) => hasClass(n, name));
const settle = async () => { for (let i = 0; i < 400; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const fire = (node, type) => { for (const fn of node.listeners[type] ?? []) fn(); };
const plain = (text) => text.replace(/\s+/g, ' ');

async function setup({ screen = 'settings', rules = [], rows = ROWS, accounts = [], fail = null, openFile = null } = {}) {
  const grids = readyGrids();
  grids.Transactions.push(...rows);
  grids.Rules.push(...rules);
  grids.Accounts.push(...accounts);
  grids.Categories.push(...STARTER_CATEGORIES.map((row) => rowOf('Categories', row)));
  grids.ImportLog.push(rowOf('ImportLog', { ImportID: 'IMP', ImportStatus: 'Completed', Filename: 'a.pdf' }));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const control = { fail };
  const fetchImpl = (url, init) => control.fail?.(decodeURIComponent(String(url)), init) ?? server.fetchImpl(url, init);
  const api = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: async () => 'tok', fetchImpl, sleep: async () => {} });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl, createApi: () => api });
  const root = new FakeEl('div');
  const rulesRoot = new FakeEl('div');
  const exportRoot = new FakeEl('div');
  root.append(rulesRoot, exportRoot);
  const files = [];
  const common = { root, documentRef: fakeDocument(), windowRef: null, editor: link.editor, loadTransactions: link.loadTransactions };
  const section = screen === 'review' ? mountReviewSection({ ...common, loadReview: link.loadReview })
    : screen === 'operations' ? mountOperationsSection(common)
      : mountSettingsSection({ ...common, rulesRoot, exportRoot, saveFile: (name, content, type) => files.push({ name, content, type }), openFile });
  await settle();
  const dialog = () => all(root, (n) => n.tagName === 'dialog').at(-1) ?? null;
  const button = (text, node = dialog() ?? root) => {
    const found = all(node, (n) => n.tagName === 'button' && textOf(n).includes(text));
    assert.ok(found.length, `нет кнопки «${text}»: ${textOf(node)}`);
    return found.at(-1);
  };
  const saved = async () => {
    await settle();
    for (let i = 0; i < 500 && textOf(root).includes('Сохраняем'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
  };
  const sheet = async (name) => (await api.readSheet(name)).rows.map(({ values }) => values);
  return {
    server, control, root, rulesRoot, exportRoot, section, files, dialog, button, saved, sheet,
    press: async (text, node) => { button(text, node).click(); await saved(); },
    toast: () => plain(byClass(root, 'toast').map(textOf).join()),
    input: (index = 0) => all(dialog(), (n) => n.tagName === 'input')[index],
    choose: (node, value) => { node.value = value; fire(node, 'change'); },
    rules: async () => (await sheet('Rules')).map((row) => [row.Pattern, row.Direction, row.CategoryID, row.IsActive]),
  };
}
const check = (input, value = true) => { input.checked = value; fire(input, 'change'); };

// ---------- правила ----------

test('«Настройки»: пустой список, проверки формы, новое правило и «Отменить»; открытие ничего не пишет', async () => {
  const ctx = await setup();
  assert.match(textOf(ctx.rulesRoot), /Уже записанные операции не меняют\..*Правил пока нет\./);
  ctx.button('+ Правило').click();
  const submit = () => ctx.button('Сохранить').click();
  submit();
  assert.match(textOf(ctx.dialog()), /Введите текст из описания\./);
  ctx.input().value = 'ab';
  submit();
  assert.match(textOf(ctx.dialog()), /хотя бы 3 буквы или цифры/);
  ctx.input().value = '  APTEKA  ';
  submit();
  assert.match(textOf(ctx.dialog()), /Выберите категорию\./);
  assert.equal(ctx.server.writes().length, 0);
  byClass(ctx.dialog(), 'cat-field')[0].click();
  ctx.button('Здоровье').click();
  submit();
  await ctx.saved();
  assert.equal(ctx.dialog(), null);
  assert.deepEqual(await ctx.rules(), [['APTEKA', 'Debit', 'health', true]]);
  assert.match(plain(textOf(ctx.rulesRoot)), /Здоровье ?1 правило.*APTEKA/, 'категория нового правила раскрыта');
  await ctx.press('Отменить');
  assert.deepEqual(await ctx.rules(), []);
  assert.match(textOf(ctx.rulesRoot), /Правил пока нет\./);
});

const openGroup = (ctx, name) => byClass(ctx.root, 'rule-cat-head').find((n) => textOf(n).includes(name)).click();
const onBox = (ctx) => all(ctx.dialog(), (n) => n.tagName === 'input' && n.type === 'checkbox')[0];

test('правило: список по категориям, выключить в окне, изменить вид операций, повтор текста, удалить', async () => {
  const ctx = await setup({ rules: [rule('r1', 'APTEKA', 'health'), rule('r2', 'MAGNUM', 'food', { MatchType: 'Exact' }), rule('r3', 'APTEKA 24', 'health')] });
  const heads = () => byClass(ctx.root, 'rule-cat-head').map((n) => plain(textOf(n)));
  assert.deepEqual(heads(), ['Здоровье 2 правила ▾', 'Продукты 1 правило ▾'], 'сначала категория, где правил больше; всё свёрнуто');
  assert.equal(byClass(ctx.root, 'rule-row').length, 0);
  openGroup(ctx, 'Продукты');
  assert.match(textOf(byClass(ctx.root, 'rule-row')[0]), /MAGNUM.*описание целиком/);
  openGroup(ctx, 'Здоровье');
  assert.deepEqual(byClass(ctx.root, 'rule-row').map((n) => textOf(n)), ['APTEKA', 'APTEKA 24'], 'раскрыта одна категория');

  byClass(ctx.root, 'rule-open')[0].click();
  check(onBox(ctx), false);
  await ctx.press('Сохранить');
  assert.match(ctx.toast(), /Правило сохранено/);
  assert.equal((await ctx.rules())[0][3], false);
  assert.match(plain(textOf(ctx.rulesRoot)), /2 правила, выключено 1.*APTEKA ?выключено/);

  byClass(ctx.root, 'rule-open')[0].click();
  assert.equal(onBox(ctx).checked, false);
  ctx.input().value = 'magnum';
  ctx.button('Сохранить').click();
  assert.match(textOf(ctx.dialog()), /Правило с таким текстом уже есть\./);
  ctx.choose(all(ctx.dialog(), (n) => n.tagName === 'select')[0], 'Income');
  assert.match(textOf(byClass(ctx.dialog(), 'cat-field')[0]), /Выберите категорию/, 'у доходов свои категории');
  byClass(ctx.dialog(), 'cat-field')[0].click();
  ctx.button('Зарплата').click();
  await ctx.press('Сохранить');
  assert.deepEqual((await ctx.rules())[0], ['magnum', 'Credit', 'salary', false]);

  openGroup(ctx, 'Продукты');
  byClass(ctx.root, 'rule-open')[0].click();
  const writes = ctx.server.writes().length;
  ctx.button('Сохранить').click();
  assert.deepEqual([ctx.dialog(), ctx.server.writes().length], [null, writes], 'без изменений форма просто закрывается');
  byClass(ctx.root, 'rule-open')[0].click();
  await ctx.press('Удалить');
  assert.match(ctx.toast(), /Правило удалено/);
  assert.equal((await ctx.rules()).length, 2);
});

test('поиск: правила всех категорий сразу, с категорией; ничего не нашлось', async () => {
  const ctx = await setup({ rules: [rule('r1', 'APTEKA', 'health'), rule('r2', 'Аптека Ёлка', 'food'), rule('r3', 'MAGNUM', 'food')] });
  const field = all(ctx.rulesRoot, (n) => n.tagName === 'input' && n.type === 'search')[0];
  field.value = 'аптека ел';
  fire(field, 'input');
  assert.deepEqual(byClass(ctx.root, 'rule-row').map((n) => plain(textOf(n))), ['Аптека Ёлка → Продукты']);
  field.value = 'apt';
  fire(field, 'input');
  assert.deepEqual(byClass(ctx.root, 'rule-row').map((n) => plain(textOf(n))), ['APTEKA → Здоровье']);
  field.value = 'нет такого';
  fire(field, 'input');
  assert.match(textOf(ctx.rulesRoot), /Ничего не нашлось\./);
  field.value = '';
  fire(field, 'input');
  assert.equal(byClass(ctx.root, 'rule-cat-head').length, 2);
});

test('сбой записи: правило не меняется, «Повторить» доводит то же действие', async () => {
  const ctx = await setup({ rules: [rule('r1', 'APTEKA', 'health')] });
  ctx.control.fail = (url, init) => (init?.method === 'POST' && url.includes('/values:batchUpdate') ? Promise.resolve({ ok: false, status: 503, json: async () => ({}) }) : null);
  openGroup(ctx, 'Здоровье');
  byClass(ctx.root, 'rule-open')[0].click();
  check(onBox(ctx), false);
  ctx.button('Сохранить').click();
  await ctx.saved();
  assert.equal((await ctx.rules())[0][3], true);
  ctx.control.fail = null;
  await ctx.press('Повторить');
  assert.equal((await ctx.rules())[0][3], false);
  assert.equal((await ctx.sheet('ChangeLog')).length, 1);
});

test('ошибка в листе Rules названа и не мешает скачать операции; «Повторить» читает заново', async () => {
  const ctx = await setup({ rules: [rule('r1', 'APTEKA', 'health', { IsActive: 'может' })] });
  assert.match(textOf(ctx.rulesRoot), /Не удалось загрузить.*Лист Rules, строка 2/);
  assert.ok(all(ctx.rulesRoot, (n) => n.hidden === true && textOf(n).includes('+ Правило')).length, 'добавить правило нельзя, пока список не прочитан');
  assert.match(textOf(ctx.exportRoot), /В файл попадут/);
  ctx.server.state.sheets.find((entry) => entry.title === 'Rules').grid.pop();
  await ctx.press('Повторить', ctx.rulesRoot);
  assert.match(textOf(ctx.rulesRoot), /Правил пока нет\./);
  ctx.section.destroy();
  assert.equal(ctx.rulesRoot.children.length + ctx.exportRoot.children.length, 0);
});

// ---------- правило из операции ----------

const labelWith = (node, text) => all(node, (n) => n.tagName === 'label' && textOf(n).includes(text))[0];
const openCard = (ctx, text) => { all(ctx.root, (n) => hasClass(n, 'operation-item')).find((n) => textOf(n).includes(text)).find((n) => n.tagName === 'button').click(); };

test('карточка операции: правило предлагается после выбора категории, пишется вместе с ней и вместе отменяется', async () => {
  const ctx = await setup({ screen: 'operations' });
  openCard(ctx, 'APTEKA');
  const row = () => labelWith(ctx.dialog(), 'Создать правило');
  assert.equal(row().hidden, true);
  byClass(ctx.dialog(), 'cat-field').find((n) => textOf(n).includes('Без категории')).click();
  ctx.button('Здоровье').click();
  assert.equal(row().hidden, false);
  check(row().find((n) => n.tagName === 'input'));
  await ctx.press('Сохранить');
  assert.match(ctx.toast(), /Операция сохранена\. Правило создано/);
  assert.deepEqual(await ctx.rules(), [['APTEKA 7', 'Debit', 'health', true]]);
  const category = async () => (await ctx.sheet('Transactions')).find((values) => values.TransactionID === 'd1').CategoryID ?? '';
  assert.equal(await category(), 'health');
  await ctx.press('Отменить');
  assert.deepEqual([await ctx.rules(), await category()], [[], '']);
});

test('операция записана, а правило нет: об этом сказано, «Повторить» дописывает только правило', async () => {
  const ctx = await setup({ screen: 'operations' });
  openCard(ctx, 'APTEKA');
  byClass(ctx.dialog(), 'cat-field').find((n) => textOf(n).includes('Без категории')).click();
  ctx.button('Здоровье').click();
  check(labelWith(ctx.dialog(), 'Создать правило').find((n) => n.tagName === 'input'));
  ctx.control.fail = (url) => (url.includes("'Rules'!") ? Promise.resolve({ ok: false, status: 403, json: async () => ({}) }) : null);
  await ctx.press('Сохранить');
  assert.match(ctx.toast(), /Операция сохранена, но правило не создано/);
  assert.equal(ctx.dialog(), null);
  ctx.control.fail = null;
  await ctx.press('Повторить');
  assert.match(ctx.toast(), /Правило создано/);
  assert.equal((await ctx.rules()).length, 1);
});

test('перевод: правило не предлагается', async () => {
  const ctx = await setup({ screen: 'operations' });
  openCard(ctx, 'Перевод');
  assert.equal(labelWith(ctx.dialog(), 'Создать правило').hidden, true);
});

test('«Требуют проверки»: правило создаётся вместе с ответом', async () => {
  const ctx = await setup({ screen: 'review' });
  const card = () => all(ctx.root, (n) => hasClass(n, 'review-card')).find((n) => textOf(n).includes('APTEKA'));
  check(labelWith(card(), 'Создать правило').find((n) => n.tagName === 'input'));
  byClass(card(), 'cat-field')[0].click();
  ctx.button('Здоровье').click();
  assert.equal(labelWith(card(), 'Создать правило').find((n) => n.tagName === 'input').checked, true);
  await ctx.press('Сохранить', card());
  assert.match(ctx.toast(), /Категория «Здоровье» у 1 операции\. Правило создано/);
  assert.deepEqual(await ctx.rules(), [['APTEKA 7', 'Debit', 'health', true]]);
  assert.equal(labelWith(all(ctx.root, (n) => hasClass(n, 'review-card')).find((n) => textOf(n).includes('Перевод')), 'Создать правило'), undefined);
});

// ---------- файлы ----------

test('«Скачать данные»: последний месяц, весь период, счёт; исключённых нет, CSV открывается в русском Excel', async () => {
  const ctx = await setup();
  const [period, format] = all(ctx.exportRoot, (n) => n.tagName === 'select');
  assert.equal(period.value, '2026-12');
  assert.match(plain(textOf(ctx.exportRoot)), /В файл попадут 3 операции: все счета\./);
  ctx.choose(period, '');
  assert.match(plain(textOf(ctx.exportRoot)), /В файл попадут 4 операции/);
  ctx.button('Скачать файл').click();
  const [{ name, content, type }] = ctx.files;
  assert.deepEqual([name, type], ['pfa-all.csv', 'text/csv;charset=utf-8']);
  const lines = content.split('\r\n');
  assert.equal(lines[0], '﻿Дата;Время;Счёт;Описание;Тип;Категория;Сумма;Валюта;Комментарий');
  assert.equal(lines[2], '03.12.2026;10:15;Halyk ·· 8025;Зарплата;Доход;Зарплата;5000,00;KZT;');
  assert.equal(lines[4], `05.11.2026;10:15;Kaspi ·· 4417;"'=1+1; ""Лавка""";Расход;Продукты;-1250,50;KZT;на ужин`);
  assert.equal(lines.length, 6);

  ctx.button('Все счета', ctx.exportRoot).click();
  check(labelWith(ctx.dialog(), 'Halyk').find((n) => n.tagName === 'input'));
  ctx.button('Готово').click();
  assert.match(plain(textOf(ctx.exportRoot)), /В файл попадёт 1 операция: Halyk ·· 8025\./);
  ctx.choose(period, '2026-11');
  assert.equal(ctx.button('Скачать файл').disabled, true);
  ctx.choose(period, '2026-12');
  ctx.choose(format, 'xlsx');
  ctx.button('Скачать файл').click();
  assert.equal(ctx.files[1].name, 'pfa-2026-12.xlsx');
  assert.equal(ctx.server.writes().length, 0);
});

test('скрытый счёт в файле не назван и в фильтре его нет, а его операции остаются', async () => {
  const ctx = await setup({ accounts: [rowOf('Accounts', { AccountID: HALYK.AccountID, Bank: 'Halyk', AccountName: 'Тайный', Currency: 'KZT', IsActive: false })] });
  assert.equal(byClass(ctx.exportRoot, 'account-filter')[0].hidden, true);
  ctx.button('Скачать файл').click();
  assert.match(ctx.files[0].content, /Скрытый счёт;Зарплата/);
  assert.doesNotMatch(ctx.files[0].content, /Тайный|8025/);
});

/** Разобрать архив без сжатия и сверить контрольные суммы. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const end = bytes.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  const files = {};
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < view.getUint16(end + 10, true); i += 1) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    const [crc, size, length, local] = [view.getUint32(at + 16, true), view.getUint32(at + 24, true), view.getUint16(at + 28, true), view.getUint32(at + 42, true)];
    assert.equal(view.getUint32(local, true), 0x04034b50);
    const start = local + 30 + length;
    const data = bytes.subarray(start, start + size);
    assert.equal(crc32(data), crc);
    files[new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + length))] = new TextDecoder().decode(data);
    at += 46 + length;
  }
  return files;
}

test('Excel: архив цел, суммы и даты — числа, опасные знаки не ломают файл', () => {
  const columns = [{ title: 'Дата', kind: 'date' }, { title: 'Описание', kind: 'text' }, { title: 'Сумма', kind: 'money' }];
  const files = unzip(toXlsx({ columns, rows: [['2026-12-31', 'A & <B> "C"\u0001 \uD83D 🙂', -5], ['', '=1+1', null], ['2026-01-01', '', 100000000000001]] }));
  assert.deepEqual(Object.keys(files), ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml']);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.match(sheet, /<c r="A2" s="2"><v>46387<\/v><\/c>/);
  assert.match(sheet, /A &amp; &lt;B&gt; &quot;C&quot; � 🙂</);
  assert.match(sheet, /<c r="C2" s="3"><v>-0\.05<\/v><\/c>/);
  assert.match(sheet, /<row r="3"><c r="B3" t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t>/, 'строка, а не формула');
  assert.match(sheet, /<v>1000000000000\.01<\/v>/);
  assert.match(sheet, /<autoFilter ref="A1:C4"\/>/);
});

test('CSV: формулы обезврежены, кавычки и переводы строк на месте', () => {
  const columns = [{ title: 'a', kind: 'text' }];
  const csv = toCsv({ columns, rows: [['+7 700'], ['-1'], [' @x'], ['две\nстроки'], ['обычный - текст'], ['\tx']] });
  assert.equal(csv, '﻿a\r\n\'+7 700\r\n\'-1\r\n\' @x\r\n"две\nстроки"\r\nобычный - текст\r\n\'\tx\r\n');
});

// ---------- загрузка правил из файла ----------

// Выдуманный файл в кодировке Windows-1251, как его сохраняет Excel: текст; категория; отметка.
const win1251 = (text) => Uint8Array.from([...text].map((char) => {
  const code = char.charCodeAt(0);
  if (code < 128) return code;
  if (char === 'ё') return 0xb8;
  if (char === 'Ё') return 0xa8;
  return code - 0x410 + 0xc0;
}));
const OLD_FILE = ['LAVKA KOFE;Кофе;', 'BURGER ONE;Кафе;', 'burger one;Кафе;', 'TOY SHOP;Магазин;', 'Иван П.;Перевод близким ;',
  'Друг А.;Друзья;Перевод', 'кэшбек;Кэшбек;', 'Отмена покупки;Разное;Возврат', 'AB;Кафе;', 'NEW PLACE;Хобби;', 'APTEKA 7;Аптека;'].join('\r\n');

test('из файла: окно показывает старые категории и куда они попадут; новые категории создаются; «Отменить» удаляет правила', async () => {
  const ctx = await setup({ rules: [rule('r1', 'APTEKA 7', 'health')], openFile: async () => ({ name: 'old.csv', bytes: win1251(OLD_FILE) }) });
  await ctx.press('Загрузить из файла');
  const text = plain(textOf(ctx.dialog()));
  assert.match(text, /old\.csv: строк 11, правил получится 6\./);
  const selects = all(ctx.dialog(), (n) => n.tagName === 'select');
  const chosen = Object.fromEntries(selects.map((node) => [node.getAttribute('aria-label'), node.value]));
  assert.equal(chosen['Куда: Кафе'], 'Expense|Кафе');
  assert.equal(chosen['Куда: Кофе'], 'Expense|Кафе');
  assert.equal(chosen['Куда: Магазин'], 'Expense|Личные покупки');
  assert.equal(chosen['Куда: Перевод близким'], 'Expense|Поддержка семьи');
  assert.equal(chosen['Куда: Друзья'], 'Transfer|');
  assert.equal(chosen['Куда: Кэшбек'], 'Income|Премия и бонусы');
  assert.equal(chosen['Куда: Разное'], '|', 'возврат не загружается');
  assert.equal(chosen['Куда: Хобби'], '|', 'неизвестная категория — не загружать, пока не выбрана');
  assert.match(text, /AB — короткий текст/);
  assert.match(text, /burger one — повтор/);
  assert.match(text, /APTEKA 7 — правило уже есть/);
  ctx.choose(selects.find((node) => (node.getAttribute('aria-label')) === 'Куда: Хобби'), 'Expense|Прочее');
  assert.match(textOf(ctx.button('Загрузить правила')), /Загрузить правила: 7/);
  await ctx.press('Загрузить правила');
  assert.match(ctx.toast(), /Правила загружены: 7/);
  const rules = await ctx.rules();
  assert.equal(rules.length, 8);
  const categories = await ctx.sheet('Categories');
  const idOf = (name) => categories.find((row) => row.Name === name)?.CategoryID;
  assert.ok(idOf('Личные покупки') && idOf('Поддержка семьи') && idOf('Премия и бонусы'), 'недостающие категории созданы');
  assert.equal(categories.find((row) => row.Name === 'Премия и бонусы').Type, 'Income');
  const byText = Object.fromEntries(rules.map(([pattern, direction, category]) => [pattern, [direction, category]]));
  assert.deepEqual(byText['Друг А.'], [null, 'TRANSFER']);
  assert.deepEqual(byText['кэшбек'], ['Credit', idOf('Премия и бонусы')]);
  assert.deepEqual(byText['LAVKA KOFE'], ['Debit', 'cafe']);
  assert.match(plain(textOf(ctx.rulesRoot)), /Не доход и не расход ?1 правило/);
  await ctx.press('Отменить', ctx.root);
  assert.deepEqual((await ctx.rules()).map(([pattern]) => pattern), ['APTEKA 7']);
});

test('из файла: пустой файл — понятное сообщение, ничего не записано', async () => {
  const ctx = await setup({ openFile: async () => ({ name: 'empty.csv', bytes: new Uint8Array() }) });
  await ctx.press('Загрузить из файла');
  assert.match(textOf(ctx.dialog()), /В файле нет строк/);
  assert.equal((await ctx.rules()).length, 0);
});

test('правило «не доход и не расход» в форме: категория не нужна', async () => {
  const ctx = await setup();
  await ctx.press('+ Правило');
  ctx.input(0).value = 'Перевод другу';
  ctx.choose(all(ctx.dialog(), (n) => n.tagName === 'select')[0], 'Transfer');
  await ctx.press('Сохранить');
  assert.deepEqual(await ctx.rules(), [['Перевод другу', null, 'TRANSFER', true]]);
});

test('из файла: «?» вместо букв — предупреждение и пометка у строки', async () => {
  const ctx = await setup({ openFile: async () => ({ name: 'q.csv', bytes: new TextEncoder().encode('?алтай А.;Друзья;Перевод\nLAVKA;Кафе;') }) });
  await ctx.press('Загрузить из файла');
  const text = plain(textOf(ctx.dialog()));
  assert.match(text, /В 1 строке вместо букв стоит «\?»/);
  assert.match(text, /CSV UTF-8/);
  assert.match(text, /\?алтай А\. — «\?» вместо буквы/);
});
