// Парсер Freedom Bank (Super Card). Все данные выдуманные: счёт, суммы, даты и описания.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFreedomPages, extractFreedomStatementInfo } from '../../parsers/freedom.js';
import { parseFreedomStatement, classifyFreedomOperation } from '../../parsers/freedom-adapter.js';
import { normalizeTransaction } from '../../js/normalizer.js';
import { validateImport } from '../../js/validator.js';
import { buildPreview, detectBank } from '../../ui/import-page.js';

const FAKE_ACCOUNT = 'KZ00FAKE000000000777';
const item = (str, x, y, width = str.length * 5) => ({ str, width, height: 8, transform: [1, 0, 0, 1, x, y] });
const header = (y = 700) => [
  item('Дата', 20, y), item('Сумма', 125, y), item('Валюта', 240, y),
  item('Операция', 310, y), item('Детали', 410, y),
];
const tx = (date, amount, currency, type, description, y) => [
  item(date, 20, y), item(amount, 125, y), item(currency, 240, y),
  item(type, 310, y), item(description, 410, y),
];
const cover = (summary) => [
  item('Выписка по карте Super Card', 20, 800),
  item('за период с 01.09.2026 по 25.10.2026', 20, 780),
  item(`${FAKE_ACCOUNT} KZT 1,000.00 ₸`, 20, 740),
  ...summary.map((line, i) => item(line, 300, 600 - i * 20)),
];
const rowsPage = (rows) => ({ pageNumber: 2, items: [...header(), ...rows.flatMap((r, i) => tx(...r, 680 - i * 20))] });

test('Freedom: шапка — период, тенговый счёт и конечный остаток', () => {
  const info = extractFreedomStatementInfo([{ pageNumber: 1, items: cover(['Перевод -300.00₸', 'Покупка -50.50₸']) }]);
  assert.equal(info.periodStart, '2026-09-01');
  assert.equal(info.periodEnd, '2026-10-25');
  assert.equal(info.accountNumber, FAKE_ACCOUNT);
  assert.equal(info.closingBalance, '1000.00');
  assert.deepEqual(info.summaryByOperation, { 'Перевод': -30000, 'Покупка': -5050 });
  assert.equal(info.cardType, 'supercard');
  assert.equal(info.parserVersion, 'freedom-supercard/1.1');
  assert.equal(extractFreedomStatementInfo([{ pageNumber: 1, items: multiCover([]) }]).cardMask, '*0000');
  const deposit = extractFreedomStatementInfo([{ pageNumber: 1, items: [item('Выписка по карте Deposit Card', 20, 800)] }]);
  assert.equal(deposit.cardType, 'deposit');
  assert.equal(detectBank([{ pageNumber: 1, items: [item('Выписка по карте Deposit Card', 20, 800)] }]), 'Freedom');
});

test('Freedom: строки, перенос описания и операции в обработке', () => {
  const pages = [
    { pageNumber: 1, items: cover([]) },
    { pageNumber: 2, items: [
      ...header(),
      ...tx('15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту.', 680),
      item('Комиссия: 0 тг.', 410, 668),
      ...tx('15.10.2026', '+700.00 ₸', 'KZT', 'Пополнение', 'Перевод с карты на карту', 640),
      ...tx('24.10.2026', '-17.00 ₸', 'KZT', 'Сумма в обработке', 'MAGAZIN TEST', 620),
    ] },
    { pageNumber: 3, items: [...header(), ...tx('07.10.2026', '+48.00 ₸', 'KZT', 'Покупка', 'Возврат. Отмена покупки', 680)] },
  ];
  const out = parseFreedomPages(pages);
  assert.equal(out.transactions.length, 3);
  assert.equal(out.pendingRows.length, 1);
  assert.equal(out.transactions[0].Description, 'Перевод с карты на карту. Комиссия: 0 тг.');
  assert.equal(out.transactions[0].AmountMinor, 30000);
  assert.equal(out.transactions[1].Direction, 'Credit');
  assert.equal(out.transactions[2].SourcePage, 3);
});

test('Freedom: типы операций определяются осторожно', () => {
  const c = (SourceOperationType, Direction, Description) => classifyFreedomOperation({ SourceOperationType, Direction, Description });
  assert.equal(c('Покупка', 'Debit', 'MAGAZIN'), 'Expense');
  assert.equal(c('Покупка', 'Credit', 'Возврат. Отмена покупки'), 'Refund');
  assert.equal(c('Пополнение', 'Credit', 'Зарплата'), 'Income');
  assert.equal(c('Пополнение', 'Credit', 'Между своими счетами'), 'Transfer');
  assert.equal(c('Перевод', 'Debit', 'Перевод с карты на карту'), 'Transfer');
  assert.equal(c('Перевод', 'Debit', 'для пополнения брокерского счета'), 'Investment');
  assert.equal(c('Неизвестно', 'Debit', 'test'), null);
});

test('Freedom: итоги шапки совпали — можно записать, остаток помечен как не сверенный', () => {
  const pages = [
    { pageNumber: 1, items: cover(['Перевод -300.00₸', 'Покупка +48.00₸', 'Сумма в обработке -17.00₸']) },
    rowsPage([
      ['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту'],
      ['07.10.2026', '+48.00 ₸', 'KZT', 'Покупка', 'Возврат. Отмена покупки'],
      ['24.10.2026', '-17.00 ₸', 'KZT', 'Сумма в обработке', 'MAGAZIN TEST'],
    ]),
  ];
  const out = parseFreedomStatement(pages);
  assert.equal(out.summaryMismatches.length, 0);
  const normalized = out.parsed.map(normalizeTransaction);
  assert.deepEqual(normalized.map((t) => [t.bank, t.accountId, t.type]), [['Freedom', FAKE_ACCOUNT, 'Transfer'], ['Freedom', FAKE_ACCOUNT, 'Refund']]);
  const report = validateImport(normalized, out.expected);
  assert.equal(report.canAutoComplete, true);
  assert.ok(report.checks.some((c) => c.code === 'RECONCILIATION_INCOMPLETE' && c.severity === 'warning'));
});

test('Freedom: итог по типу не совпал или тип не указан в шапке — предупреждение, запись не запрещена', () => {
  const pages = [
    { pageNumber: 1, items: cover(['Перевод -300.00₸', 'Покупка -99.00₸']) },
    rowsPage([
      ['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту'],
      ['07.10.2026', '-50.00 ₸', 'KZT', 'Покупка', 'MAGAZIN'],
      ['08.10.2026', '+10.00 ₸', 'KZT', 'Пополнение', 'Зарплата'],
    ]),
  ];
  const out = parseFreedomStatement(pages);
  assert.deepEqual(out.summaryMismatches.map((m) => m.operation).sort(), ['Покупка', 'Пополнение']);
  const report = validateImport(out.parsed.map(normalizeTransaction), out.expected);
  assert.equal(report.canAutoComplete, true, 'решение владельца: расхождение итогов не запрещает запись');
  assert.ok(report.checks.some((c) => c.code === 'SOURCE_SUMMARY_MISMATCH' && c.severity === 'warning'));
});

test('Freedom: без итогов в шапке сверить нечем — запись заблокирована', () => {
  const pages = [
    { pageNumber: 1, items: cover([]) },
    rowsPage([['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту']]),
  ];
  const out = parseFreedomStatement(pages);
  const report = validateImport(out.parsed.map(normalizeTransaction), out.expected);
  assert.equal(report.canAutoComplete, false);
  assert.ok(report.checks.some((c) => c.code === 'SOURCE_SUMMARY_MISSING'));
});

test('Freedom: строка в другой валюте не импортируется молча', () => {
  const pages = [
    { pageNumber: 1, items: cover(['Перевод -300.00₸']) },
    rowsPage([
      ['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту'],
      ['16.10.2026', '-5.00', 'USD', 'Покупка', 'SHOP'],
    ]),
  ];
  const out = parseFreedomStatement(pages);
  assert.equal(out.parsed.length, 1, 'строка не в тенге не попала в операции');
  assert.ok(out.warnings.some((w) => ['UNSUPPORTED_CURRENCY', 'UNPARSED_TRANSACTION_LINE'].includes(w.code)));
  const report = validateImport(out.parsed.map(normalizeTransaction), out.expected);
  assert.equal(report.canAutoComplete, false);
  assert.ok(report.checks.some((c) => c.code === 'UNRECOGNIZED_ROWS'));
});

test('Freedom: без шапки импорт останавливается', () => {
  assert.throws(() => parseFreedomStatement([rowsPage([['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'X']])]), /шапки выписки Freedom/);
});

test('Выбор банка по тексту PDF и предпросмотр Freedom', async () => {
  const freedom = [
    { pageNumber: 1, items: cover(['Перевод -300.00₸']) },
    rowsPage([['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту']]),
  ];
  assert.equal(detectBank(freedom), 'Freedom');
  assert.equal(detectBank([{ pageNumber: 1, items: [item('Выписка по Kaspi Gold', 20, 800)] }]), 'Kaspi');
  assert.equal(detectBank([{ pageNumber: 1, items: [item('Что-то другое', 20, 800)] }]), 'Kaspi');
  const preview = await buildPreview(freedom, { importId: 'imp-1', idFactory: (() => { let n = 0; return () => `id-${++n}`; })() });
  assert.equal(preview.drafts.length, 1);
  assert.equal(preview.drafts[0].tx.bank, 'Freedom');
  assert.equal(preview.report.canAutoComplete, true);
});

test('Freedom: строки описания над датой относятся к своей операции, сумма может стоять строкой ниже', () => {
  // Как в настоящей выписке: всё в строке центрировано по вертикали, строки описания через 13 pt,
  // между операциями зазор больше. Сумма второй операции на 5 pt ниже строки с датой.
  const pages = [
    { pageNumber: 1, items: cover([]) },
    { pageNumber: 2, items: [
      ...header(),
      ...tx('01.10.2026', '-10.00 ₸', 'KZT', 'Покупка', 'MAGAZIN ODIN', 674),
      item('Назначение:Выплата вклада по', 410, 641),
      item('02.10.2026', 20, 628), item('KZT', 240, 628), item('Другое', 310, 628), item('Договору № ТЕСТ', 410, 628),
      item('+20.00 ₸', 125, 623),
      item('от 01.01.2026', 410, 615),
      item('Сумма в', 310, 595), item('03.10.2026', 20, 589), item('-5.00 ₸', 125, 589), item('KZT', 240, 589), item('MAGAZIN DVA', 410, 589),
      item('обработке', 310, 583),
    ] },
  ];
  const out = parseFreedomPages(pages);
  assert.equal(out.warnings.length, 0);
  assert.deepEqual(out.transactions.map((t) => [t.SourceOperationType, t.Description, t.AmountMinor]), [
    ['Покупка', 'MAGAZIN ODIN', 1000],
    ['Другое', 'Назначение:Выплата вклада по Договору № ТЕСТ от 01.01.2026', 2000],
  ]);
  assert.equal(out.pendingRows.length, 1);
  assert.equal(out.pendingRows[0].Description, 'MAGAZIN DVA');
});

test('Freedom: итоги шапки без знака и нулевые типы без строк сверяются', () => {
  const pages = [
    { pageNumber: 1, items: cover(['Перевод -300.00₸', 'Платеж по кредиту 0.00₸', 'Овердрафт 0.00₸', 'Сумма в обработке 17.00₸']) },
    rowsPage([
      ['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Перевод с карты на карту'],
      ['24.10.2026', '-17.00 ₸', 'KZT', 'Сумма в обработке', 'MAGAZIN TEST'],
    ]),
  ];
  const out = parseFreedomStatement(pages);
  assert.deepEqual(out.summaryMismatches, []);
});

test('Freedom: платёж, снятие наличных и операции по вкладу', () => {
  const c = (SourceOperationType, Direction, Description) => classifyFreedomOperation({ SourceOperationType, Direction, Description });
  assert.equal(c('Платеж', 'Debit', 'POS 00000000 Оплата'), 'Expense');
  assert.equal(c('Снятие', 'Debit', 'ATM ASTANA'), 'Transfer');
  assert.equal(c('Другое', 'Credit', 'Назначение:Выплата вклада по Договору'), 'Transfer');
  assert.equal(c('Другое', 'Debit', 'Назначение:Прием вклада по договору'), 'Transfer');
  assert.equal(c('Другое', 'Credit', 'Исполнение платежного документа'), 'Income');
});

const FAKE_USD = 'KZ00FAKE000000000USD';
const multiCover = (summary) => [
  item('Выписка по карте Super Card', 20, 800),
  item('за период с 01.09.2026 по 25.10.2026', 20, 780),
  item(`${FAKE_ACCOUNT} KZT 1,000.00 ₸`, 20, 740),
  item(`Номер карты: **0000 ${FAKE_USD} USD 7.00 $`, 20, 720),
  ...summary.map((line, i) => item(line, 300, 600 - i * 20)),
];
const multiPages = (summary) => [
  { pageNumber: 1, items: multiCover(summary) },
  rowsPage([
    ['15.10.2026', '-300.00 ₸', 'KZT', 'Перевод', 'Между своими счетами'],
    ['15.10.2026', '+2.00 $', 'USD', 'Пополнение', 'Между своими счетами по курсу 150'],
    ['16.10.2026', '-50.00 ₸', 'KZT', 'Покупка', 'MAGAZIN'],
    ['17.10.2026', '+10.00 $', 'USD', 'Пополнение', "Withdrawal of client's own funds"],
  ]),
];

test('Freedom мультивалютная: операции в долларах идут на долларовый счёт из шапки', () => {
  // В шапке итоги в тенге: доллары пересчитаны банком по одному курсу (здесь 100 ₸ за доллар).
  const out = parseFreedomStatement(multiPages(['Перевод -300.00₸', 'Пополнение +1,200.00₸', 'Покупка -50.00₸']));
  assert.deepEqual(out.accounts.map((a) => [a.currency, a.accountNumber, a.closingBalance]), [['KZT', FAKE_ACCOUNT, '1000.00'], ['USD', FAKE_USD, '7.00']]);
  assert.deepEqual(out.parsed.map((p) => [p.currency, p.accountId, p.type]), [
    ['KZT', FAKE_ACCOUNT, 'Transfer'], ['USD', FAKE_USD, 'Transfer'], ['KZT', FAKE_ACCOUNT, 'Expense'], ['USD', FAKE_USD, 'Transfer'],
  ]);
  assert.deepEqual(out.convertedOperations, ['Пополнение'], 'разница по пополнениям объяснена пересчётом долларов');
  assert.deepEqual(out.summaryMismatches, []);
  assert.equal(out.expected.unrecognizedRowCount, 0);
});

test('Freedom мультивалютная: валюта без счёта в шапке не записывается молча', () => {
  const pages = multiPages([]);
  pages[1].items.push(...tx('18.10.2026', '-1.00 €', 'EUR', 'Покупка', 'SHOP', 600));
  const out = parseFreedomStatement(pages);
  assert.ok(out.warnings.some((w) => w.code === 'UNSUPPORTED_CURRENCY' && w.currency === 'EUR'));
  assert.equal(out.expected.unrecognizedRowCount, 1);
});

test('Freedom мультивалютная: предпросмотр делится по счетам, сводный отчёт и итоги каждого счёта', async () => {
  let n = 0;
  const preview = await buildPreview(multiPages(['Перевод -300.00₸', 'Пополнение +1,200.00₸', 'Покупка -50.00₸']), { importId: 'imp-main', idFactory: () => `id-${++n}` });
  assert.equal(preview.parts.length, 2);
  assert.deepEqual(preview.parts.map((p) => [p.currency, p.info.accountNumber, p.info.closingBalance, p.drafts.length]), [['KZT', FAKE_ACCOUNT, '1000.00', 2], ['USD', FAKE_USD, '7.00', 2]]);
  assert.equal(preview.parts[0].importId, 'imp-main');
  assert.notEqual(preview.parts[1].importId, 'imp-main');
  assert.equal(preview.report.canAutoComplete, true);
  assert.equal(preview.report.totals.count, 4);
  assert.ok(!preview.report.checks.some((c) => c.code === 'MIXED_CURRENCIES'), 'валюты сверяются по счетам, не вместе');
  assert.deepEqual(preview.accounts.map((a) => [a.currency, a.count, a.credit, a.debit]), [['KZT', 2, 0, 35000], ['USD', 2, 1200, 0]]);
});

// Старая годовая выписка (17.12.2026): «Сумма в / обработке» на разрыве страницы, покупка в юанях.
test('Freedom: «Сумма в / обработке» на разрыве страницы не прилипает к покупке выше', () => {
  const pages = [
    { pageNumber: 1, items: cover([]) },
    { pageNumber: 2, items: [...header(), ...tx('15.10.2026', '-300.00 ₸', 'KZT', 'Покупка', 'MAGAZIN', 680), item('Сумма в', 310, 658)] },
    { pageNumber: 3, items: [...header(), ...tx('16.10.2026', '-17.00 ₸', 'KZT', 'обработке', 'TAXI', 680)] },
  ];
  const out = parseFreedomPages(pages);
  assert.deepEqual(out.transactions.map((r) => r.SourceOperationType), ['Покупка']);
  assert.deepEqual(out.pendingRows.map((r) => r.SourceOperationType), ['Сумма в обработке']);
});

test('Freedom: сумма со знаком ¥ читается; курсы двух валют находятся по итогам шапки', () => {
  const FAKE_CNY = 'KZ00FAKE000000000CNY';
  const pages = multiPages(['Перевод -300.00₸', 'Пополнение +1,200.00₸', 'Покупка -1,050.00₸']);
  pages[0].items.push(item(`${FAKE_CNY} CNY 0.00 ¥`, 20, 700));
  pages[1].items.push(...tx('18.10.2026', '-20.00 ¥', 'CNY', 'Покупка', 'SHOP CN', 560));
  const out = parseFreedomStatement(pages);
  assert.equal(out.expected.unrecognizedRowCount, 0);
  assert.ok(out.parsed.some((p) => p.currency === 'CNY' && p.amount === '20.00' && p.direction === 'Debit'));
  assert.deepEqual(out.summaryMismatches, [], 'доллары по 100 ₸, юани по 50 ₸');
  assert.deepEqual(out.rates, { USD: 100, CNY: 50 });
});
