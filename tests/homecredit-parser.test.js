import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, detect, BANK } from '../parsers/homecredit-adapter.js';

// ───────── Конструктор выдуманных страниц (геометрия повторяет шаблон выписки) ─────────

const DETAILS_X = 107; // левый край колонки деталей
const DATE_X = 42;
const TIME_X = 55;
const AMOUNT_RIGHT = 360;
const MCC_RIGHT = 558;
const LINE = 11.7; // шаг строк внутри ячейки
const HEADER_Y = 597.7;
const IBAN_DEBIT = 'KZ00FAKE000000000001';
const IBAN_CREDIT = 'KZ00FAKE000000000002';
const FOOTER = 'AО «Home Credit Bank» (ДБ АО «ForteBank»), БИК INLMKZKA';

const at = (str, x, y, height = 10) => ({ str, width: str.length * 5, height, transform: [1, 0, 0, 1, x, y] });
const atRight = (str, rightX, y, height = 10) => {
  const width = str.length * 5;
  return { str, width, height, transform: [1, 0, 0, 1, rightX - width, y] };
};

function infoItems({ iban = IBAN_DEBIT, card = '400000******4110', product = 'дебетовой', period = 'с 01.11.2026 по 15.12.2026', available = '1 234,56 ₸' }) {
  const out = [];
  if (iban) out.push(at('IBAN:', 124, 762.7), at(iban, 152, 762.7), at('ИИН клиента:', 322, 762.7), at('000000000000', 389, 762.7));
  out.push(at('Номер карточки:', 124, 748.7), at(card, 207, 748.7), at('Дата выписки:', 322, 748.7));
  out.push(at('Выписка', 32, 685.5, 20));
  if (period) out.push(at(`по ${product} карте за период ${period}`, 32, 654.9, 12));
  out.push(at(`Доступный остаток на момент выписки (15.12.2026) — ${available}`, 32, 632.9, 12));
  return out;
}

function headerItems() {
  return [
    at('Дата', 39, HEADER_Y), at('операции', 39, 586),
    at('Детали операции', 109, HEADER_Y),
    at('Cумма', 333.5, HEADER_Y), at('Бонусы', 419.5, HEADER_Y), at('MCC', 534.3, HEADER_Y),
    at('код категории', 502, 583.6, 8), at('продавца', 519.5, 574.2, 8),
  ];
}

/**
 * row: { date, time, desc: [строки], category, amount: '- 1 000,00 ₸', mcc?: ['4121', 'Taxicabs'], bonus? }
 * Возвращает элементы и высоту строки.
 */
function rowItems(row, y) {
  const out = [at(row.date, DATE_X, y)];
  if (row.time) out.push(at(row.time, TIME_X, y - LINE));
  row.desc.forEach((line, k) => out.push(at(line, DETAILS_X, y - k * LINE)));
  const categoryY = y - (row.desc.length - 1) * LINE - 13.4;
  if (row.category) out.push(at(row.category, DETAILS_X, categoryY, 8));
  if (row.amount) out.push(atRight(row.amount, AMOUNT_RIGHT, y));
  if (row.mcc) {
    out.push(atRight(row.mcc[0], MCC_RIGHT, y - 0.7));
    out.push(atRight(row.mcc[1], MCC_RIGHT, categoryY, 8));
  }
  if (row.bonus) out.push(atRight(row.bonus, 455, y));
  const height = Math.max((row.desc.length - 1) * LINE + 13.4 + 22.5, 47);
  return { items: out, height };
}

/** continuation: { time, category } — хвост строки с предыдущей страницы. */
function buildPage({ n = 1, first = false, info = {}, rows = [], continuation = null, extra = [] }) {
  const items = [];
  let y;
  if (first) {
    items.push(...infoItems(info), ...headerItems());
    y = 551.7;
  } else {
    y = 807.7;
  }
  if (continuation) {
    if (continuation.time) items.push(at(continuation.time, TIME_X, y));
    if (continuation.category) items.push(at(continuation.category, DETAILS_X, y, 8));
    y -= 36;
  }
  for (const row of rows) {
    const built = rowItems(row, y);
    items.push(...built.items);
    y -= built.height;
  }
  items.push(at(' ', 300, 300), at(FOOTER, 32, 41.7), ...extra);
  return { pageNumber: n, items };
}

const row = (over = {}) => ({
  date: '14.12.2026',
  time: '07:58',
  desc: ['Перевод на карту OZEN *0000'],
  category: 'Исходящие переводы',
  amount: '- 13 000,00 ₸',
  ...over,
});
const shop = (over = {}) => row({ desc: ['MAGAZIN TEST'], category: 'Покупки и траты', amount: '- 1 170,00 ₸', mcc: ['5411', 'Grocery Stores,'], ...over });
const topUp = (over = {}) => row({ desc: ['С карты другого банка'], category: 'Пополнения', amount: '+ 3 600,00 ₸', mcc: ['6012', 'Merchandise and'], ...over });

// ───────── Шапка ─────────

test('шапка дебетовой карты: IBAN, период, окончание карты, остаток', () => {
  const r = parse([buildPage({ first: true, rows: [row()] })]);
  assert.equal(r.info.accountNumber, IBAN_DEBIT);
  assert.equal(r.info.periodStart, '2026-11-01');
  assert.equal(r.info.periodEnd, '2026-12-15');
  assert.equal(r.info.cardMask, '*4110');
  assert.equal(r.info.closingBalance, '1234.56');
  assert.equal(r.info.parserVersion, 'homecredit-debit/1.0');
  assert.equal(r.parsed[0].accountId, IBAN_DEBIT);
  assert.equal(BANK, 'Home Credit');
});

test('шапка кредитной карты: остаток выписки — доступная сумма (решение владельца 16.12.2026)', () => {
  const info = { iban: IBAN_CREDIT, card: '400000******5220', product: 'кредитной', available: '77 000,00 ₸' };
  const r = parse([buildPage({ first: true, info, rows: [row()] })]);
  assert.equal(r.info.parserVersion, 'homecredit-credit/1.0');
  assert.equal(r.info.cardMask, '*5220');
  assert.equal(r.info.closingBalance, '77000.00');
  assert.equal(r.expected.closingBalance, '77000.00');
  assert.equal(r.info.availableAmount, '77000.00');
  assert.ok(r.warnings.some((w) => w.code === 'AVAILABLE_NOT_BALANCE'));
});

test('шапка: нет IBAN, периода или таблицы — ошибка по-русски', () => {
  assert.throws(() => parse([buildPage({ first: true, info: { iban: null }, rows: [row()] })]), /не найден номер счёта/);
  assert.throws(() => parse([buildPage({ first: true, info: { period: null }, rows: [row()] })]), /не найден период/);
  assert.throws(() => parse([{ pageNumber: 1, items: [at('что-то другое', 100, 700)] }]), /Не удалось прочитать данные шапки/);
});

// ───────── Строки ─────────

test('операция: дата, время, сумма, направление, описание без категории', () => {
  const r = parse([buildPage({ first: true, rows: [row(), shop(), topUp()] })]);
  assert.equal(r.parsed.length, 3);
  assert.deepEqual(
    { ...r.parsed[0], accountId: undefined },
    {
      bank: 'Home Credit', accountId: undefined, date: '2026-12-14', time: '07:58', amount: '13000.00', currency: 'KZT',
      direction: 'Debit', type: 'Transfer', description: 'Перевод на карту OZEN *0000', sourceTransactionId: null,
    },
  );
  assert.equal(r.parsed[1].type, 'Expense');
  assert.equal(r.parsed[1].description, 'MAGAZIN TEST'); // MCC и категория в описание не попадают
  assert.equal(r.parsed[2].direction, 'Credit');
  assert.equal(r.parsed[2].amount, '3600.00');
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('перенос описания на 2 и 3 строки', () => {
  const rows = [
    row({ desc: ['Вознаграждение за', 'безналичную транзакцию'], category: 'Прочие', amount: '- 0,78 ₸' }),
    row({ desc: ['Вознаграждение за наличную', 'транзакцию', 'TEST'], category: 'Прочие', amount: '- 14 161,19 ₸' }),
    shop(),
  ];
  const r = parse([buildPage({ first: true, rows })]);
  assert.deepEqual(r.parsed.map((t) => t.description), [
    'Вознаграждение за безналичную транзакцию',
    'Вознаграждение за наличную транзакцию TEST',
    'MAGAZIN TEST',
  ]);
  assert.deepEqual(r.parsed.map((t) => t.amount), ['0.78', '14161.19', '1170.00']);
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('вторая страница без заголовка читается по геометрии первой', () => {
  const page2 = buildPage({ n: 2, rows: [topUp({ date: '08.12.2026', time: '08:04' }), shop({ date: '01.12.2026' })] });
  const r = parse([buildPage({ first: true, rows: [row()] }), page2]);
  assert.equal(r.parsed.length, 3);
  assert.deepEqual(r.parsed.map((t) => t.date), ['2026-12-14', '2026-12-08', '2026-12-01']);
  assert.equal(r.parsed[1].time, '08:04');
});

test('операция на стыке страниц: время и категория на следующей странице', () => {
  // На первой странице строка оборвана после описания и суммы; время и категория — вверху второй.
  const page1 = buildPage({
    first: true,
    rows: [row({ time: null, category: null })],
  });
  const page2 = buildPage({ n: 2, continuation: { time: '07:58', category: 'Исходящие переводы' }, rows: [shop({ date: '12.12.2026' })] });
  const r = parse([page1, page2]);
  assert.equal(r.parsed.length, 2);
  assert.equal(r.parsed[0].type, 'Transfer');
  assert.equal(r.parsed[0].time, '07:58');
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('колонки «Бонусы» и «MCC» не попадают в операцию', () => {
  const r = parse([buildPage({ first: true, rows: [shop({ bonus: '+ 12 Б', mcc: ['4121', 'Limousines and Taxicabs'] })] })]);
  assert.equal(r.parsed.length, 1);
  assert.equal(r.parsed[0].amount, '1170.00');
  assert.equal(r.parsed[0].description, 'MAGAZIN TEST');
});

// ───────── Типы ─────────

test('каждый тип операции и направление', () => {
  const rows = [
    shop(),
    row({ desc: ['Вознаграждение за наличную', 'транзакцию'], category: 'Прочие', amount: '- 100,00 ₸' }),
    row({ desc: ['Штраф № 1 за просрочку уплаты'], category: 'Прочие', amount: '- 200,00 ₸' }),
    row({ desc: ['Kaspi Bank *0000'], amount: '- 300,00 ₸' }),
    row({ desc: ['Перевод на карту Home Card', '*0000'], amount: '- 400,00 ₸' }),
    row({ desc: ['Пополнение с карты Home Card', '*0000'], category: 'Пополнения', amount: '+ 500,00 ₸' }),
    topUp(),
  ];
  const r = parse([buildPage({ first: true, rows })]);
  assert.deepEqual(r.unmapped, []);
  assert.deepEqual(r.parsed.map((t) => `${t.type}/${t.direction}`), [
    'Expense/Debit', 'Expense/Debit', 'Expense/Debit', 'Transfer/Debit', 'Transfer/Debit', 'Transfer/Credit', 'Transfer/Credit',
  ]);
});

test('неизвестный тип и несовпадение типа с направлением — unmapped, строка не теряется', () => {
  const rows = [
    row({ desc: ['Что-то новое'], category: 'Кэшбэк', amount: '+ 5,00 ₸' }),
    shop({ amount: '+ 7,00 ₸' }), // покупка с приходом
    row({ desc: ['Бонус'], category: 'Прочие', amount: '+ 1,00 ₸' }), // «Прочие» не по списку
    shop(),
  ];
  const r = parse([buildPage({ first: true, rows })]);
  assert.equal(r.parsed.length, 1);
  assert.deepEqual(r.unmapped.map((u) => u.sourceRowNumber), [1, 2, 3]);
  assert.equal(r.unmapped[0].sourceOperationType, 'Кэшбэк: Что-то новое');
  assert.equal(r.expected.unrecognizedRowCount, 3);
});

test('операция в обработке не возвращается, только предупреждение с числом', () => {
  const rows = [shop(), shop({ desc: ['MAGAZIN TEST (в обработке)'] })];
  const r = parse([buildPage({ first: true, rows })]);
  assert.equal(r.parsed.length, 1);
  assert.ok(r.warnings.some((w) => w.code === 'PENDING_SKIPPED'));
});

test('«ХОЛДИНГ» в названии контрагента не считается операцией в обработке', () => {
  const r = parse([buildPage({ first: true, rows: [shop({ desc: ['ТОО ХОЛДИНГ TEST'] })] })]);
  assert.equal(r.parsed.length, 1);
  assert.equal(r.warnings.some((w) => w.code === 'PENDING_SKIPPED'), false);
});

test('неподдерживаемая валюта и строка без суммы — в нераспознанных', () => {
  const rows = [shop({ amount: '- 5,00 $' }), shop({ amount: null }), shop()];
  const r = parse([buildPage({ first: true, rows })]);
  assert.equal(r.parsed.length, 1);
  assert.ok(r.warnings.some((w) => w.code === 'UNSUPPORTED_CURRENCY'));
  assert.ok(r.warnings.some((w) => w.code === 'ROW_UNREADABLE'));
  assert.equal(r.expected.unrecognizedRowCount, 2);
});

test('постороннее слово в колонке даты считается и блокирует', () => {
  const page = buildPage({ first: true, rows: [shop()], extra: [at('ЛИШНЕЕ', DATE_X, 300)] });
  const r = parse([page]);
  assert.ok(r.expected.unrecognizedRowCount >= 1);
});

// ───────── Сверка ─────────

test('сверки нет: в выписке нет остатка на начало и итогов — summaryMissing', () => {
  const r = parse([buildPage({ first: true, rows: [shop()] })]);
  const e = r.expected;
  assert.equal(e.openingBalance, null);
  assert.equal(e.totalCredit, null);
  assert.equal(e.totalDebit, null);
  assert.equal(e.summaryMissing, true);
  assert.equal(e.reconciliationComplete, false);
  assert.deepEqual(e.summaryMismatches, []);
  assert.equal(e.periodStart, '2026-11-01');
  assert.equal(e.closingBalance, '1234.56');
});

test('одинаковые по сумме операции различимы по времени', () => {
  const rows = [shop({ time: '10:00' }), shop({ time: '10:01' })];
  const r = parse([buildPage({ first: true, rows })]);
  assert.notEqual(r.parsed[0].time, r.parsed[1].time);
});

// ───────── detect ─────────

test('detect: выписка Home Credit — да; Halyk, Kaspi и Freedom — нет', () => {
  assert.equal(detect([buildPage({ first: true, rows: [shop()] })]), true);
  const halyk = [{ pageNumber: 1, items: [at('АО "Народный Банк Казахстана"', 100, 700), at('БИК: HSBKKZKX', 100, 680)] }];
  const kaspi = [{ pageNumber: 1, items: [at('АО «Kaspi Bank»', 100, 700), at('Выписка по Kaspi Gold', 100, 680), at('Перевод Home Credit', 100, 660)] }];
  const freedom = [{ pageNumber: 1, items: [at('АО «Freedom Finance Bank»', 100, 700), at('БИК: KSNVKZKA', 100, 680)] }];
  assert.equal(detect(halyk), false);
  assert.equal(detect(kaspi), false);
  assert.equal(detect(freedom), false);
  assert.equal(detect([]), false);
});
