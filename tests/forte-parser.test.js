import test from 'node:test';
import assert from 'node:assert/strict';
import { BANK, detect, parse } from '../parsers/forte-adapter.js';

// ---------- Выдуманная выписка: сборка страниц с координатами ----------
// Колонки: Дата (слева), Сумма, Описание, Детализация (три последних — по правому краю).
const CENTERS = { date: 65, amount: 150, type: 250, details: 430 };
const RIGHT = { amount: 190, type: 295, details: 560 };
const CHAR_W = 4;
const LINE_PITCH = 10;

function item(str, x, y) {
  return { str, width: str.length * CHAR_W, height: 8, transform: [1, 0, 0, 1, x, y] };
}
function centered(str, cx, y) {
  const w = str.length * CHAR_W;
  return item(str, cx - w / 2, y);
}
function rightAligned(str, edge, y) {
  return item(str, edge - str.length * CHAR_W, y);
}
// n строк с шагом LINE_PITCH, центрированные по высоте строки таблицы
function stack(lines, cy) {
  const top = cy + ((lines.length - 1) * LINE_PITCH) / 2;
  return lines.map((text, i) => [text, top - i * LINE_PITCH]);
}

const ACCOUNT = 'KZ00FAKE000000000001';

function headerItems(overrides = {}) {
  const h = {
    period: 'За период: с 01.11.2026 по 30.11.2026г.',
    account: `Номер счета: ${ACCOUNT}`,
    available: 'Доступно на 30.11.2026: 1234.50 KZT',
    currency: 'Валюта счета: KZT',
    ...overrides,
  };
  const items = [item('Выписка по карточному счету', 40, 800)];
  if (h.period) items.push(item(h.period, 330, 800));
  items.push(item('ТЕСТОВ ТЕСТ ТЕСТОВИЧ', 40, 770));
  if (h.account) items.push(item(h.account, 330, 750));
  if (h.available) items.push(item(h.available, 40, 740));
  if (h.currency) items.push(item(h.currency, 330, 740));
  items.push(item('Детализация выписки по Дебетовой карте', 40, 710));
  return items;
}

function tableHeader(y) {
  return [
    centered('Дата', CENTERS.date, y),
    centered('Сумма', CENTERS.amount, y),
    centered('Описание', CENTERS.type, y),
    centered('Детализация', CENTERS.details, y),
  ];
}

// row: { date, amount, fx?, type, details: [строки] }
function rowItems(row, cy) {
  const out = [centered(row.date, CENTERS.date, cy)];
  const amountLines = row.fx ? [row.amount, row.fx] : [row.amount];
  for (const [text, y] of stack(amountLines, cy)) out.push(rightAligned(text, RIGHT.amount, y));
  out.push(rightAligned(row.type, RIGHT.type, cy));
  for (const [text, y] of stack(row.details || [], cy)) out.push(rightAligned(text, RIGHT.details, y));
  const lines = Math.max((row.details || []).length, amountLines.length, 1);
  return { items: out, height: Math.max(22, lines * LINE_PITCH + 12) };
}

function makePage(pageNumber, rows, { withHeader = pageNumber === 1, footer = false, headerOverrides } = {}) {
  const items = [];
  let y;
  if (pageNumber === 1) {
    items.push(...headerItems(headerOverrides));
    items.push(...tableHeader(690));
    y = 690;
  } else {
    items.push(...tableHeader(800));
    y = 800;
  }
  if (!withHeader) items.splice(items.findIndex((i) => i.str === 'Дата'), 4);
  for (const row of rows) {
    const { items: its, height } = rowItems(row, y - 8 - 0);
    // сдвиг: центр строки = y - height/2
    const shift = -(height / 2) + 8;
    for (const it of its) it.transform[5] += shift;
    items.push(...its);
    y -= height;
  }
  if (footer) {
    items.push(item('Сформировано в Интернет Банкинге', 40, y - 30));
    items.push(item('Реквизиты: АО «ForteBank», Республика Казахстан, БИК: IRTYKZKA.', 40, y - 50));
    items.push(item('Контактные данные: тел. 000, веб-сайт: forte.example', 40, y - 65));
  }
  return { pageNumber, items };
}

const row = (date, amount, type, details = [], fx) => ({ date, amount, type, details, fx });

function onePage(rows, options) {
  return [makePage(1, rows, { footer: true, ...options })];
}

// ---------- detect ----------
test('detect: выписка Forte узнаётся по заголовку и реквизитам банка', () => {
  assert.equal(detect(onePage([row('01.11.2026', '-100.00 KZT', 'Покупка', ['MAGAZIN TEST'])])), true);
  assert.equal(BANK, 'Forte');
});

test('detect: выписки других банков не подходят', () => {
  const kaspi = [{ pageNumber: 1, items: [item('Kaspi Gold', 40, 800), item('Выписка по счёту KZ00FAKE000000000002', 40, 780)] }];
  const freedom = [{ pageNumber: 1, items: [item('Freedom Bank Kazakhstan', 40, 800), item('Выписка по карте', 40, 780)] }];
  assert.equal(detect(kaspi), false);
  assert.equal(detect(freedom), false);
});

test('detect: упоминание ForteBank в описании чужой выписки не считается', () => {
  const pages = [{
    pageNumber: 1,
    items: [item('Kaspi Gold. Перевод на карту, АО «ForteBank»', 40, 800)],
  }];
  assert.equal(detect(pages), false);
});

test('detect: заголовок без реквизитов банка не подходит', () => {
  const pages = [{ pageNumber: 1, items: [item('Выписка по карточному счету', 40, 800)] }];
  assert.equal(detect(pages), false);
});

test('detect: пустой и битый вход даёт false, а не исключение', () => {
  assert.equal(detect([]), false);
  assert.equal(detect(null), false);
});

// ---------- шапка ----------
test('шапка: счёт, период, остаток на конец, версия парсера', () => {
  const r = parse(onePage([row('05.11.2026', '-100.00 KZT', 'Покупка', ['MAGAZIN TEST'])]));
  assert.equal(r.info.accountNumber, ACCOUNT);
  assert.equal(r.info.periodStart, '2026-11-01');
  assert.equal(r.info.periodEnd, '2026-11-30');
  assert.equal(r.info.closingBalance, '1234.50');
  assert.equal(r.info.parserVersion, 'forte-card/1.0');
  assert.equal('cardMask' in r.info, false);
  assert.equal(r.parsed[0].accountId, ACCOUNT);
  assert.equal(r.parsed[0].bank, 'Forte');
});

test('шапка: нет номера счёта или периода — понятная ошибка по-русски', () => {
  assert.throws(
    () => parse(onePage([], { headerOverrides: { account: '' } })),
    /номер счёта/
  );
  assert.throws(
    () => parse(onePage([], { headerOverrides: { period: '' } })),
    /период/
  );
  assert.throws(
    () => parse(onePage([], { headerOverrides: { currency: '' } })),
    /валют/
  );
});

test('шапка: остаток не на дату конца периода не используется', () => {
  const r = parse(onePage([row('05.11.2026', '-100.00 KZT', 'Покупка', ['X'])], {
    headerOverrides: { available: 'Доступно на 02.12.2026: 99.00 KZT' },
  }));
  assert.equal(r.info.closingBalance, undefined);
  assert.equal(r.expected.closingBalance, null);
  assert.ok(r.warnings.some((w) => w.code === 'BALANCE_DATE_MISMATCH'));
});

// ---------- строки таблицы ----------
test('перенос описания: 1, 2 и 3 строки, в том числе над строкой с датой и под ней', () => {
  const r = parse(onePage([
    row('10.11.2026', '-10.00 KZT', 'Покупка', ['MAGAZIN TEST, ALMATY, KZ']),
    row('09.11.2026', '-20.00 KZT', 'Покупка', ['MAGAZIN TEST, FAKE Bank, MCC: 5', '262, APPLE PAY']),
    row('08.11.2026', '-30.00 KZT', 'Платеж', ['Fake. Оплата проезда NameVC=Транспорт VC=22', 'VC2=76 ServiceId=908 ID=e8e5 ec44 8a', 'a5 f492 BONUS_AMOUNT=1.00']),
  ]));
  assert.equal(r.parsed.length, 3);
  assert.equal(r.parsed[0].description, 'Покупка: MAGAZIN TEST, ALMATY, KZ');
  assert.equal(r.parsed[1].description, 'Покупка: MAGAZIN TEST, FAKE Bank, MCC: 5262, APPLE PAY');
  assert.equal(
    r.parsed[2].description,
    'Платеж: Fake. Оплата проезда NameVC=Транспорт VC=22 VC2=76 ServiceId=908 ID=e8e5 ec44 8aa5 f492 BONUS_AMOUNT=1.00'
  );
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('перенос внутри MCC: «M» + «CC:» склеиваются без пробела, перенос на пробеле — с пробелом', () => {
  const r = parse(onePage([
    row('10.11.2026', '-10.00 KZT', 'Покупка', ['SHOP TEST, FAKE Bank of Test, M', 'CC: 7832, APPLE PAY']),
    row('09.11.2026', '5.00 KZT', 'Пополнение счета', ['FAKE Bank, ATM/POS: 00000000, IVAN', 'IVANOV, ALMATY, KZ']),
  ]));
  assert.equal(r.parsed[0].description, 'Покупка: SHOP TEST, FAKE Bank of Test, MCC: 7832, APPLE PAY');
  assert.equal(r.parsed[1].description, 'Пополнение счета: FAKE Bank, ATM/POS: 00000000, IVAN IVANOV, ALMATY, KZ');
});

test('сумма в валюте счёта и пометка в другой валюте: пометка не принимается за сумму', () => {
  const r = parse(onePage([
    row('10.11.2026', '-500.00 KZT', 'Покупка', ['SERVICE TEST, MCC: 5734'], '(1.00 USD)'),
  ]));
  assert.equal(r.parsed.length, 1);
  assert.equal(r.parsed[0].amount, '500.00');
  assert.equal(r.parsed[0].currency, 'KZT');
  assert.equal(r.parsed[0].description, 'Покупка: SERVICE TEST, MCC: 5734 (1.00 USD)');
});

test('строка без детализации', () => {
  const r = parse(onePage([row('10.11.2026', '-77.50 KZT', 'Комиссия')]));
  assert.equal(r.parsed.length, 1);
  assert.equal(r.parsed[0].description, 'Комиссия');
  assert.equal(r.parsed[0].amount, '77.50');
});

test('стык страниц: операции обеих страниц, повторный заголовок и колонтитул не попадают в разбор', () => {
  const page1 = makePage(1, [
    row('10.11.2026', '-10.00 KZT', 'Покупка', ['MAGAZIN TEST']),
    row('09.11.2026', '20.00 KZT', 'Пополнение счета', ['FAKE Bank, ATM/POS: 1', 'FAKE, KZ']),
  ]);
  const page2 = makePage(2, [
    row('08.11.2026', '-30.00 KZT', 'Покупка', ['MAGAZIN TEST 2', 'KZ, APPLE PAY']),
    row('07.11.2026', '-40.00 KZT', 'Комиссия', ['Погашение комиссии']),
  ], { footer: true });
  const r = parse([page1, page2]);
  assert.deepEqual(r.parsed.map((t) => t.amount), ['10.00', '20.00', '30.00', '40.00']);
  assert.deepEqual(r.parsed.map((t) => t.date), ['2026-11-10', '2026-11-09', '2026-11-08', '2026-11-07']);
  assert.equal(r.parsed[2].description, 'Покупка: MAGAZIN TEST 2 KZ, APPLE PAY');
  assert.equal(r.expected.unrecognizedRowCount, 0);
  // ничего из колонтитула в описаниях
  assert.ok(r.parsed.every((t) => !/Реквизиты|Сформировано|ForteBank/.test(t.description)));
});

test('вторая страница без повторного заголовка таблицы использует колонки первой', () => {
  const page1 = makePage(1, [row('10.11.2026', '-10.00 KZT', 'Покупка', ['MAGAZIN TEST'])]);
  const page2 = makePage(2, [row('09.11.2026', '-20.00 KZT', 'Покупка', ['MAGAZIN TEST'])], { withHeader: false, footer: true });
  const r = parse([page1, page2]);
  assert.equal(r.parsed.length, 2);
});

// ---------- типы операций ----------
test('каждый известный тип: тип PFA и направление из знака суммы', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 KZT', 'Покупка', ['A']),
    row('19.11.2026', '2.00 KZT', 'Покупка бонусами', ['B']),
    row('18.11.2026', '-3.00 KZT', 'Платеж', ['C']),
    row('17.11.2026', '4.00 KZT', 'Платеж', ['D']),
    row('16.11.2026', '5.00 KZT', 'Пополнение счета', ['E']),
    row('15.11.2026', '-6.00 KZT', 'Перевод', ['F']),
    row('14.11.2026', '7.00 KZT', 'Перевод', ['G']),
    row('13.11.2026', '-8.00 KZT', 'Списание', ['Погашение кредита']),
    row('12.11.2026', '-9.00 KZT', 'Комиссия', ['Погашение комиссии']),
  ]));
  assert.deepEqual(
    r.parsed.map((t) => [t.type, t.direction]),
    [
      ['Expense', 'Debit'],
      ['Refund', 'Credit'],
      ['Expense', 'Debit'],
      ['Refund', 'Credit'],
      ['Transfer', 'Credit'],
      ['Transfer', 'Debit'],
      ['Transfer', 'Credit'],
      ['Expense', 'Debit'],
      ['Expense', 'Debit'],
    ]
  );
  assert.equal(r.unmapped.length, 0);
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('сумма всегда положительная, sourceTransactionId не выдумывается', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.50 KZT', 'Покупка', ['A']),
    row('19.11.2026', '2000.00 KZT', 'Пополнение счета', ['B']),
  ]));
  assert.deepEqual(r.parsed.map((t) => t.amount), ['1.50', '2000.00']);
  assert.ok(r.parsed.every((t) => t.sourceTransactionId === null && t.time === null));
});

test('направление и тип согласованы для всех операций', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 KZT', 'Покупка', ['A']),
    row('19.11.2026', '2.00 KZT', 'Покупка бонусами', ['B']),
    row('18.11.2026', '3.00 KZT', 'Пополнение счета', ['C']),
    row('17.11.2026', '-4.00 KZT', 'Списание', ['D']),
  ]));
  for (const t of r.parsed) {
    if (t.type === 'Expense' || t.type === 'Investment') assert.equal(t.direction, 'Debit');
    if (t.type === 'Income' || t.type === 'Refund') assert.equal(t.direction, 'Credit');
  }
});

test('неизвестный тип: строка в unmapped, в parsed не попадает, счётчик растёт', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 KZT', 'Покупка', ['A']),
    row('19.11.2026', '-2.00 KZT', 'Странная операция', ['B']),
  ]));
  assert.equal(r.parsed.length, 1);
  assert.deepEqual(r.unmapped, [{ sourceRowNumber: 2, sourceOperationType: 'Странная операция' }]);
  assert.equal(r.expected.unrecognizedRowCount, 1);
});

test('известный тип с неожиданным знаком суммы не угадывается', () => {
  const r = parse(onePage([row('20.11.2026', '1.00 KZT', 'Покупка', ['A'])]));
  assert.equal(r.parsed.length, 0);
  assert.deepEqual(r.unmapped, [{ sourceRowNumber: 1, sourceOperationType: 'Покупка (Credit)' }]);
});

// ---------- отложенные, нераспознанные, валюта ----------
test('отложенная операция: не в parsed, в предупреждении только число', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 KZT', 'Покупка', ['A']),
    row('20.11.2026', '-2.00 KZT', 'Покупка', ['Операция в обработке']),
  ]));
  assert.equal(r.parsed.length, 1);
  const w = r.warnings.find((x) => x.code === 'HELD_OPERATIONS');
  assert.ok(w);
  assert.match(w.message, /: 1\./);
  assert.doesNotMatch(w.message, /2\.00/);
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('строка с нечитаемой суммой не пропадает молча', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 KZT', 'Покупка', ['A']),
    row('19.11.2026', 'abc KZT', 'Покупка', ['B']),
  ]));
  assert.equal(r.parsed.length, 1);
  assert.equal(r.expected.unrecognizedRowCount, 1);
  assert.ok(r.warnings.some((w) => w.code === 'UNRECOGNIZED_ROWS'));
});

test('лишний текст в колонке даты считается нераспознанной строкой', () => {
  const pages = onePage([row('20.11.2026', '-1.00 KZT', 'Покупка', ['A'])]);
  pages[0].items.push(item('мусор', 55, 655));
  const r = parse(pages);
  assert.equal(r.parsed.length, 1);
  assert.equal(r.expected.unrecognizedRowCount, 1);
});

test('операция в валюте, которой нет в шапке: UNSUPPORTED_CURRENCY и блок', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 USD', 'Покупка', ['A']),
    row('19.11.2026', '-2.00 KZT', 'Покупка', ['B']),
  ]));
  assert.equal(r.parsed.length, 1);
  assert.ok(r.warnings.some((w) => w.code === 'UNSUPPORTED_CURRENCY'));
  assert.equal(r.expected.unrecognizedRowCount, 1);
});

test('в выписке без операций — предупреждение, а не ошибка', () => {
  const r = parse(onePage([]));
  assert.equal(r.parsed.length, 0);
  assert.ok(r.warnings.some((w) => w.code === 'NO_OPERATIONS'));
});

// ---------- сверка ----------
test('сверка: остатка на начало и итогов в выписке нет — парсер ничего не выдумывает', () => {
  const r = parse(onePage([row('20.11.2026', '-1.00 KZT', 'Покупка', ['A'])]));
  assert.equal(r.expected.openingBalance, null);
  assert.equal(r.expected.totalDebit, null);
  assert.equal(r.expected.totalCredit, null);
  assert.equal(r.expected.closingBalance, '1234.50');
  assert.equal(r.expected.periodStart, '2026-11-01');
  assert.equal(r.expected.periodEnd, '2026-11-30');
  assert.equal(r.expected.summaryMissing, true);
  assert.equal(r.expected.reconciliationComplete, false);
  assert.deepEqual(r.expected.summaryMismatches, []);
  assert.ok(r.warnings.some((w) => w.code === 'NO_RECONCILIATION_DATA'));
});

test('предупреждения не содержат сумм, номера счёта и имён', () => {
  const r = parse(onePage([
    row('20.11.2026', '-1.00 USD', 'Покупка', ['A']),
    row('19.11.2026', '-2.00 KZT', 'Странная операция', ['B']),
  ]));
  for (const w of r.warnings) {
    assert.doesNotMatch(w.message, /KZ00FAKE|ТЕСТОВ|1234\.50/);
  }
});

// ---------- посимвольный текст ----------
// Некоторые PDF отдают каждый символ и каждый пробел отдельным элементом.
function splitToChars(pages) {
  return pages.map((page) => ({
    ...page,
    items: page.items.flatMap((it) => {
      const chars = [...it.str];
      const w = it.width / chars.length;
      return chars.map((ch, i) => ({
        str: ch,
        width: w,
        height: it.height,
        transform: [1, 0, 0, 1, it.transform[4] + i * w, it.transform[5]],
      }));
    }),
  }));
}

test('посимвольные элементы дают тот же результат, что и целые строки', () => {
  const rows = [
    row('10.11.2026', '-500.00 KZT', 'Покупка', ['SHOP TEST, FAKE Bank of Test, M', 'CC: 7832, APPLE PAY'], '(1.00 USD)'),
    row('09.11.2026', '20.00 KZT', 'Пополнение счета', ['FAKE Bank, ATM/POS: 1, IVAN', 'IVANOV, ALMATY, KZ']),
  ];
  const whole = onePage(rows);
  const chars = splitToChars(whole);
  assert.equal(detect(chars), true);
  assert.deepEqual(parse(chars), parse(whole));
  assert.equal(parse(chars).parsed.length, 2);
});

// ---------- дополнения по аудиту ----------
test('«ХОЛДИНГ» в названии контрагента не считается операцией в обработке', () => {
  const r = parse(onePage([row('20.11.2026', '-1.00 KZT', 'Покупка', ['TOO TEST ХОЛДИНГ'])]));
  assert.equal(r.parsed.length, 1);
  assert.equal(r.warnings.some((w) => w.code === 'HELD_OPERATIONS'), false);
});

test('сумма со знаком «+»: плюс не делает операцию списанием', () => {
  const r = parse(onePage([
    row('20.11.2026', '+ 5.00 KZT', 'Пополнение счета', ['A']),
    row('19.11.2026', '+5.00 KZT', 'Пополнение счета', ['B']),
  ]));
  assert.deepEqual(r.parsed.map((t) => [t.direction, t.amount]), [['Credit', '5.00'], ['Credit', '5.00']]);
  assert.equal(r.expected.unrecognizedRowCount, 0);
});

test('нулевая сумма не становится операцией: предупреждение со счётчиком', () => {
  const r = parse(onePage([
    row('20.11.2026', '0.00 KZT', 'Комиссия', ['Погашение комиссии']),
    row('19.11.2026', '-1.00 KZT', 'Покупка', ['A']),
  ]));
  assert.equal(r.parsed.length, 1);
  assert.ok(r.warnings.some((w) => w.code === 'ZERO_AMOUNT_SKIPPED'));
  assert.equal(r.expected.unrecognizedRowCount, 0);
});
