import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, detect, BANK } from '../parsers/halyk-adapter.js';

// ───────── Конструктор выдуманных страниц (геометрия повторяет раскладку выписки) ─────────

const CENTERS = { date1: 43.6, date2: 90.1, desc: 164, sum: 240.6, cur: 287, inc: 341.8, exp: 407.5, comm: 465, card: 533 };
const PITCH = 9.2; // шаг строк внутри ячейки
const PAD = 3.3; // отступ между строками таблицы

const ACC_KZT = 'KZ00FAKE000000000001';
const ACC_USD = 'KZ00FAKE000000000002';
const ACC_EUR = 'KZ00FAKE000000000003';
const CARD = '400000******4110';

const item = (str, centerX, y) => {
  const width = str.length * 4.6;
  return { str, width, height: 8, transform: [1, 0, 0, 1, centerX - width / 2, y] };
};

function headerItems(yDesc) {
  const y = yDesc;
  return [
    item('Дата', CENTERS.date1, y + PITCH), item('проведения', CENTERS.date1, y), item('операции', CENTERS.date1, y - PITCH),
    item('Дата', CENTERS.date2, y + PITCH), item('обработки', CENTERS.date2, y), item('операции', CENTERS.date2, y - PITCH),
    item('Описание операции', CENTERS.desc, y),
    item('Сумма', CENTERS.sum, y + 4.6), item('операции', CENTERS.sum, y - 4.6),
    item('Валюта', CENTERS.cur, y + 4.6), item('операции', CENTERS.cur, y - 4.6),
    item('Приход в', CENTERS.inc, y + 4.6), item('валюте счета', CENTERS.inc, y - 4.6),
    item('Расход в', CENTERS.exp, y + 4.6), item('валюте счета', CENTERS.exp, y - 4.6),
    item('Комиссия', CENTERS.comm, y), item('№ карточки/счета', CENTERS.card, y),
  ];
}

function infoItems(opts) {
  const {
    accounts = [['KZT', ACC_KZT], ['USD', ACC_USD], ['EUR', ACC_EUR]],
    opening = '1 000,00 KZT; 0,00 USD; 0,00 EUR;',
    closing = '1 500,00 KZT; 0,00 USD; 0,00 EUR;',
    period = 'с 01.11.2026 по 30.11.2026',
    card = '*4110',
    omitAccounts = false,
    omitPeriod = false,
  } = opts;
  const out = [
    item('АО "Народный Банк Казахстана"', 540, 790),
    item('БИК: HSBKKZKX', 540, 743),
    item('ФИО: ТЕСТОВ ТЕСТ ТЕСТОВИЧ', 100, 680),
  ];
  if (!omitPeriod) out.push(item(`Период выписки: ${period}`, 440, 664));
  accounts.forEach(([cur, acc], i) => {
    if (!omitAccounts) out.push(item(`Номер счета ${cur}: ${acc}`, 110, 637 - i * 10));
  });
  if (card) out.push(item(`Номер карточки: ${card}`, 60, 637 - accounts.length * 10));
  out.push(item(`Входящий остаток: ${opening}`, 460, 637));
  out.push(item(`Исходящий остаток: ${closing}`, 460, 627));
  return out;
}

/**
 * row: { date, date2?, desc: [строки], sum, cur, inc, exp, comm, card: [строки], above? }
 * above — сколько строк описания стоит выше строки с датой.
 */
function rowItems(row, topY) {
  const above = row.above ?? 0;
  const descLines = row.desc;
  const cardLines = row.card ?? [CARD];
  const anchorY = topY - above * PITCH;
  const out = [
    item(row.date, CENTERS.date1, anchorY),
    item(row.date2 ?? row.date, CENTERS.date2, anchorY),
    item(row.sum ?? '0,00', CENTERS.sum, anchorY),
    item(row.inc ?? '0,00', CENTERS.inc, anchorY),
    item(row.exp ?? '0,00', CENTERS.exp, anchorY),
    item(row.comm ?? '0,00', CENTERS.comm, anchorY),
  ];
  if (row.cur !== null) out.push(item(row.cur ?? 'KZT', CENTERS.cur, anchorY));
  descLines.forEach((line, k) => out.push(item(line, CENTERS.desc, topY - k * PITCH)));
  cardLines.forEach((line, k) => out.push(item(line, CENTERS.card, anchorY - k * PITCH)));
  const lines = Math.max(descLines.length, cardLines.length + above);
  return { items: out, height: lines * PITCH + PAD };
}

function buildPage({ n = 1, first = false, rows = [], totals = null, continuation = null, info = {}, footer = true, yDesc = first ? 483.1 : 808 }) {
  const items = [...headerItems(yDesc)];
  if (first) items.push(...infoItems(info));
  let y = yDesc - 21.7;
  if (totals) {
    items.push(item('Всего:', CENTERS.date1, y));
    for (const t of totals) {
      y -= 12.6;
      items.push(item(t.cur, CENTERS.date1, y), item(t.inc, CENTERS.inc, y), item(t.exp, CENTERS.exp, y), item(t.comm, CENTERS.comm, y));
    }
    y -= 12.5;
  }
  if (continuation) {
    continuation.desc?.forEach((line, k) => items.push(item(line, CENTERS.desc, y - k * PITCH)));
    continuation.card?.forEach((line, k) => items.push(item(line, CENTERS.card, y - k * PITCH)));
    y -= Math.max(continuation.desc?.length ?? 0, continuation.card?.length ?? 0) * PITCH + PAD;
  }
  for (const row of rows) {
    const built = rowItems(row, y);
    items.push(...built.items);
    y -= built.height;
  }
  items.push(item(' ', 300, 200)); // пустые элементы pdf.js встречаются
  if (footer) {
    items.push(item('Выписка по счету: Мультивалютный договор №000-FAKE', 140, 37.2), item(String(n), 561, 37.2));
  }
  return { pageNumber: n, items };
}

// Типичные строки
const buy = (over = {}) => ({ date: '05.11.2026', desc: ['Операция оплаты у', 'коммерсанта MAGAZIN TEST'], sum: '-1 000,00', exp: '-1 000,00', ...over });
const salary = (over = {}) => ({ date: '02.11.2026', desc: ['Поступление на счет ТОО', '"TEST-1"'], sum: '2 000,00', inc: '2 000,00', card: [ACC_KZT, '(KZT)'], ...over });
const totals = (inc, exp, comm) => [{ cur: 'KZT', inc, exp, comm }];

// Итого для базового набора: +2 000,00 −1 000,00 −150,00 → 1 000 + 850 = 1 850, поэтому остаток на конец 1 850,00
const BASE_INFO = { closing: '1 850,00 KZT; 0,00 USD; 0,00 EUR;' };
const baseRows = () => [
  salary(),
  buy(),
  { date: '08.11.2026', desc: ['Ежемесячная комиссия за', 'обслуживание карточки', 'Regular Charge'], sum: '0,00', cur: null, comm: '-150,00' },
];

/** Сверка как в приложении: остаток на начало + приход − расход = остаток на конец; итоги. */
function reconcile(result) {
  const cents = (s) => Math.round(parseFloat(s) * 100);
  let credit = 0;
  let debit = 0;
  for (const t of result.parsed) {
    if (t.direction === 'Credit') credit += cents(t.amount);
    else debit += cents(t.amount);
  }
  const e = result.expected;
  return {
    balance: cents(e.openingBalance) + credit - debit === cents(e.closingBalance),
    credit: credit === cents(e.totalCredit),
    debit: debit === cents(e.totalDebit),
  };
}

const baseDoc = (extraPages = []) => [
  buildPage({ n: 1, first: true, info: BASE_INFO, rows: baseRows(), totals: totals('2 000,00', '-1 000,00', '-150,00') }),
  ...extraPages,
];

// ───────── Шапка ─────────

test('шапка: счета, период, остатки, окончание карты', () => {
  const r = parse(baseDoc());
  assert.equal(r.info.accountNumber, ACC_KZT);
  assert.equal(r.info.periodStart, '2026-11-01');
  assert.equal(r.info.periodEnd, '2026-11-30');
  assert.equal(r.info.closingBalance, '1850.00');
  assert.equal(r.info.cardMask, '*4110');
  assert.equal(r.info.parserVersion, 'halyk-card/1.0');
  assert.equal(r.expected.openingBalance, '1000.00');
  assert.equal(r.expected.closingBalance, '1850.00');
  assert.deepEqual(r.accounts.map((a) => a.currency), ['KZT', 'USD', 'EUR']);
  assert.equal(r.accounts[0].accountNumber, ACC_KZT);
  assert.equal(BANK, 'Halyk');
});

test('шапка: нет номера счёта или периода — ошибка по-русски', () => {
  const noAccount = [buildPage({ first: true, info: { omitAccounts: true }, rows: baseRows() })];
  assert.throws(() => parse(noAccount), /не найден номер счёта/);
  const noPeriod = [buildPage({ first: true, info: { omitPeriod: true }, rows: baseRows() })];
  assert.throws(() => parse(noPeriod), /не найден период/);
  assert.throws(() => parse([{ pageNumber: 1, items: [item('что-то другое', 100, 700)] }]), /Не удалось прочитать данные шапки/);
});

// ───────── Строки, переносы, типы ─────────

test('операции: сумма и направление берутся из колонок прихода/расхода', () => {
  const r = parse(baseDoc());
  assert.equal(r.parsed.length, 3);
  const [income, expense, fee] = r.parsed;
  assert.deepEqual(
    { amount: income.amount, direction: income.direction, type: income.type, accountId: income.accountId, date: income.date, time: income.time },
    { amount: '2000.00', direction: 'Credit', type: 'Income', accountId: ACC_KZT, date: '2026-11-02', time: null },
  );
  assert.equal(expense.type, 'Expense');
  assert.equal(expense.direction, 'Debit');
  assert.equal(expense.description, 'Операция оплаты у коммерсанта MAGAZIN TEST');
  assert.equal(fee.amount, '150.00');
  assert.equal(fee.type, 'Expense');
  assert.equal(fee.currency, 'KZT');
  assert.equal(fee.description, 'Ежемесячная комиссия за обслуживание карточки Regular Charge');
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('перенос описания: 3 строки под датой и строки над датой', () => {
  const rows = [
    buy({ date: '03.11.2026', desc: ['Операция оплаты у', 'коммерсанта MAGAZIN', 'TEST FILIAL'], exp: '-100,00', sum: '-100,00' }),
    buy({ date: '04.11.2026', desc: ['Операция оплаты у', 'коммерсанта MAGAZIN', 'TEST ABOVE'], above: 1, exp: '-200,00', sum: '-200,00' }),
    buy({ date: '05.11.2026', desc: ['Операция оплаты у', 'коммерсанта ONE', 'TWO', 'THREE'], above: 2, exp: '-300,00', sum: '-300,00' }),
  ];
  const doc = [buildPage({ first: true, info: BASE_INFO, rows })];
  const r = parse(doc);
  assert.deepEqual(r.parsed.map((t) => t.description), [
    'Операция оплаты у коммерсанта MAGAZIN TEST FILIAL',
    'Операция оплаты у коммерсанта MAGAZIN TEST ABOVE',
    'Операция оплаты у коммерсанта ONE TWO THREE',
  ]);
  assert.deepEqual(r.parsed.map((t) => t.amount), ['100.00', '200.00', '300.00']);
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('операция на стыке страниц: хвост описания на следующей странице', () => {
  const page1 = buildPage({
    n: 1, first: true, info: BASE_INFO, totals: totals('2 000,00', '-1 150,00', '0,00'),
    rows: [salary(), buy({ desc: ['Операция оплаты у', 'коммерсанта MAGAZIN'], card: [ACC_KZT, '(KZT)'], exp: '-1 150,00', sum: '-1 150,00' })],
  });
  const page2 = buildPage({ n: 2, continuation: { desc: ['TEST SEAM'] }, rows: [buy({ date: '06.11.2026', desc: ['Операция оплаты у', 'коммерсанта NEXT'], exp: '-50,00', sum: '-50,00' })] });
  const r = parse([page1, page2]);
  assert.equal(r.parsed.length, 3);
  assert.equal(r.parsed[1].description, 'Операция оплаты у коммерсанта MAGAZIN TEST SEAM');
  assert.equal(r.parsed[2].description, 'Операция оплаты у коммерсанта NEXT');
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('строки на второй странице читаются по заголовку этой страницы', () => {
  const page2 = buildPage({ n: 2, rows: [buy({ date: '09.11.2026', exp: '-10,00', sum: '-10,00' })] });
  const r = parse([...baseDoc(), page2]);
  assert.equal(r.parsed.length, 4);
  assert.equal(r.parsed[3].amount, '10.00');
});

test('каждый тип операции и направление', () => {
  const rows = [
    buy({ date: '01.11.2026' }),
    { date: '02.11.2026', desc: ['Перевод на другую карту'], sum: '-500,00', exp: '-500,00' },
    { date: '03.11.2026', desc: ['Снятие денег через', 'банкомат TEST ATM'], sum: '-300,00', exp: '-300,00' },
    { date: '04.11.2026', desc: ['Перевод на кредит TEST', 'Погашение кредита'], sum: '-200,00', exp: '-200,00', card: [ACC_KZT, '(KZT)'] },
    { date: '05.11.2026', desc: ['Погашение банковской', 'задолженности'], sum: '-100,00', exp: '-100,00', card: [ACC_KZT, '(KZT)'] },
    { date: '06.11.2026', desc: ['Оплата картотеки X Оплата', 'комиссии TEST'], sum: '-10,00', exp: '-10,00', card: [ACC_KZT, '(KZT)'] },
    { date: '07.11.2026', desc: ['Поступление перевода'], sum: '700,00', inc: '700,00' },
    { date: '08.11.2026', desc: ['Пополнение через Auto', 'Kassa Auto Kassa.', 'Референс операции:', 'AK000000000001. Номер', 'отделении: 1. Дата:', '08.11.2026'], sum: '400,00', inc: '400,00', card: [ACC_KZT, '(KZT)'] },
    { date: '09.11.2026', desc: ['Пополнение карточного', 'счета через платежный', 'терминал 00000001'], sum: '90,00', inc: '90,00', card: [ACC_KZT, '(KZT)'] },
    { date: '10.11.2026', desc: ['Поступление на карту', 'CASH TO CARD BY IIN'], sum: '80,00', inc: '80,00' },
    { date: '11.11.2026', desc: ['Возврат покупки', 'MAGAZIN TEST'], sum: '60,00', inc: '60,00' },
  ];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.deepEqual(r.unmapped, []);
  assert.deepEqual(
    r.parsed.map((t) => `${t.type}/${t.direction}`),
    ['Expense/Debit', 'Transfer/Debit', 'Transfer/Debit', 'Transfer/Debit', 'Transfer/Debit', 'Expense/Debit',
     'Income/Credit', 'Income/Credit', 'Income/Credit', 'Income/Credit', 'Refund/Credit'],
  );
  assert.equal(r.parsed[7].sourceTransactionId, 'AK000000000001');
  assert.equal(r.parsed[6].sourceTransactionId, null);
  assert.ok(r.parsed[7].description.endsWith('08.11.2026'));
});

test('неизвестный тип и несовпадение типа с направлением — unmapped, строка не теряется', () => {
  const rows = [
    { date: '01.11.2026', desc: ['Новая операция банка', 'TEST'], sum: '-5,00', exp: '-5,00' },
    { date: '02.11.2026', desc: ['Операция оплаты у', 'коммерсанта MAGAZIN TEST'], sum: '7,00', inc: '7,00' }, // покупка с приходом
    buy({ date: '03.11.2026' }),
  ];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed.length, 1);
  assert.deepEqual(r.unmapped.map((u) => u.sourceRowNumber), [1, 2]);
  assert.equal(r.unmapped[0].sourceOperationType, 'Новая операция банка TEST');
  assert.equal(r.expected.unrecognizedRowCount, 2);
});

test('сумма операции не используется: скрытая комиссия попадает в расход по валюте счёта', () => {
  const rows = [{ date: '01.11.2026', desc: ['Перевод на другую карту'], sum: '-1 000,00', exp: '-1 200,00' }];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed[0].amount, '1200.00');
});

test('зеркальные строки без движения по счёту: предупреждение со счётчиком, не операция', () => {
  const rows = [
    salary(),
    { date: '02.11.2026', desc: ['Поступление P2P TEST', 'App P2P'], sum: '2 000,00', card: [ACC_KZT, '(KZT)'] },
  ];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed.length, 1);
  const w = r.warnings.find((x) => x.code === 'NO_BALANCE_EFFECT');
  assert.ok(w && /: 1$/.test(w.message));
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('операция в обработке не возвращается, только предупреждение с числом', () => {
  const rows = [buy(), buy({ date: '06.11.2026', desc: ['Операция оплаты у', 'коммерсанта TEST (в обработке)'] })];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed.length, 1);
  const w = r.warnings.find((x) => x.code === 'PENDING_SKIPPED');
  assert.ok(w && /: 1$/.test(w.message));
});

test('валюта без счёта в шапке: UNSUPPORTED_CURRENCY и строка в нераспознанных', () => {
  const rows = [buy({ cur: 'GBP', card: ['400000******4110'] })];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed.length, 0);
  assert.ok(r.warnings.some((w) => w.code === 'UNSUPPORTED_CURRENCY'));
  assert.equal(r.expected.unrecognizedRowCount, 1);
});

test('валюта USD получает счёт USD', () => {
  const rows = [buy({ cur: 'USD', exp: '-5,00', sum: '-5,00', card: [ACC_USD, '(USD)'] })];
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows })]);
  assert.equal(r.parsed[0].accountId, ACC_USD);
  assert.equal(r.parsed[0].currency, 'USD');
});

test('нераспознанный текст в таблице считается и блокирует', () => {
  const page = buildPage({ first: true, info: BASE_INFO, rows: baseRows() });
  page.items.push(item('09.11.2026', CENTERS.date1, 700 - 600)); // дата без остальных ячеек
  const r = parse([page]);
  assert.ok(r.expected.unrecognizedRowCount >= 1);
});

// ───────── Сверка ─────────

test('сверка совпала: остаток и итоги', () => {
  const r = parse(baseDoc());
  assert.deepEqual(reconcile(r), { balance: true, credit: true, debit: true });
  assert.equal(r.expected.totalCredit, '2000.00');
  assert.equal(r.expected.totalDebit, '1150.00'); // 1 000 расход + 150 комиссия
});

test('сверка не совпала: потерянная строка видна и по остатку, и по итогам', () => {
  const rows = baseRows().slice(0, 2); // комиссия потеряна
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows, totals: totals('2 000,00', '-1 000,00', '-150,00') })]);
  const check = reconcile(r);
  assert.equal(check.balance, false);
  assert.equal(check.debit, false);
});

test('сверка не совпала: итоги выписки не равны сумме операций', () => {
  const r = parse([buildPage({ first: true, info: BASE_INFO, rows: baseRows(), totals: totals('2 000,00', '-1 000,00', '-100,00') })]);
  assert.equal(reconcile(r).debit, false);
});

test('мультивалютная шапка: у счетов есть остатки и итоги', () => {
  const r = parse(baseDoc());
  const usd = r.accounts.find((a) => a.currency === 'USD');
  assert.equal(usd.accountNumber, ACC_USD);
  assert.equal(usd.expected.openingBalance, '0.00');
  assert.equal(usd.expected.totalCredit, '0.00');
  assert.equal(r.info.accounts, r.accounts);
});

// ───────── detect ─────────

test('detect: выписка Halyk — да; Kaspi и Freedom — нет', () => {
  assert.equal(detect(baseDoc()), true);
  const kaspi = [{ pageNumber: 1, items: [item('АО «Kaspi Bank»', 100, 700), item('Выписка по Kaspi Gold за период', 100, 680), item('БИК: CASPKZKA', 100, 660)] }];
  const freedom = [{ pageNumber: 1, items: [item('АО «Freedom Finance Bank»', 100, 700), item('Выписка по карте', 100, 680), item('БИК: KSNVKZKA', 100, 660)] }];
  assert.equal(detect(kaspi), false);
  assert.equal(detect(freedom), false);
  assert.equal(detect([]), false);
});

test('предпросмотр: счета USD и EUR из шапки без операций не становятся отдельными импортами', async () => {
  const { buildPreview, detectBank } = await import('../ui/import-page.js');
  const pages = baseDoc();
  assert.equal(detectBank(pages), 'Halyk');
  const preview = await buildPreview(pages, { existing: [] });
  assert.equal(preview.parts.length, 1);
  assert.equal(preview.report.canAutoComplete, true);
});
