import { pagesText } from './text.js';
import { readHalyk, formatCents, toIsoDate } from './halyk.js';

export const BANK = 'Halyk';

const PARSER_VERSION = 'halyk-card/1.0';

/** Только по шапке: БИК и название банка есть только в выписках Halyk. */
export function detect(pages) {
  if (!Array.isArray(pages) || !pages.length) return false;
  const head = pagesText(pages.slice(0, 1));
  return /HSBKKZKX/.test(head) && /Народный\s+Банк\s+Казахстана/i.test(head);
}

// Типы операций Halyk. Порядок важен: первое совпадение. Нет совпадения — unmapped.
// Описание нормализуется: нижний регистр, «ё» → «е».
const TYPE_RULES = [
  [/^ежемесячная комиссия/, 'Expense'],
  [/^комиссия(?=\s|$)/, 'Expense'],
  [/^операция оплаты у коммерсанта/, 'Expense'],
  [/^оплата картотеки/, 'Expense'],
  [/^возврат(?=\s|$)/, 'Refund'],
  [/^перевод на другую карту/, 'Transfer'],
  [/^снятие (денег|наличных)/, 'Transfer'],
  // Погашение кредита и долга банку — Expense (решение владельца, единое правило для всех банков).
  [/^перевод на кредит/, 'Expense'],
  [/^погашение банковской задолженности/, 'Expense'],
  [/^пополнение (через auto kassa|карточного счета|через платежный терминал)/, 'Income'],
  [/^поступление (на счет|на карту|перевода|p2p)/, 'Income'],
];

const DEBIT_TYPES = new Set(['Expense', 'Investment']);
const CREDIT_TYPES = new Set(['Income', 'Refund']);

// Операции «в обработке», «заблокировано», «холд» не возвращаются, только счётчик в предупреждении.
// Слова ищутся целиком: «холд» не должен срабатывать на «ХОЛДИНГ» в названии контрагента.
const PENDING_RE = /в обработке|(^|[^а-яё])(холд|заблокирован[а-яё]*)($|[^а-яё])/i;

const normalize = (description) => description.toLowerCase().replace(/ё/g, 'е');

function classify(description, direction) {
  const rule = TYPE_RULES.find(([re]) => re.test(normalize(description)));
  if (!rule) return null;
  const type = rule[1];
  if (DEBIT_TYPES.has(type) && direction !== 'Debit') return null;
  if (CREDIT_TYPES.has(type) && direction !== 'Credit') return null;
  return type;
}

export function parse(pages) {
  const { info, totals, rows, strays } = readHalyk(pages);

  const accountByCurrency = new Map(info.accounts.map((a) => [a.currency, a.accountNumber]));
  const defaultCurrency = totals.length === 1 ? totals[0].currency : info.accounts[0].currency;

  const parsed = [];
  const unmapped = [];
  const counters = new Map(); // code → { message, count, page }
  let unrecognized = 0;

  const warn = (code, message, page) => {
    const entry = counters.get(code);
    if (entry) entry.count += 1;
    else counters.set(code, { message, count: 1, page });
  };
  const reject = (code, message, row) => {
    unrecognized += 1;
    warn(code, message, row.page);
  };

  for (const stray of strays) {
    unrecognized += stray.count;
    counters.set(`STRAY_TEXT_P${stray.page}`, { message: 'Текст в таблице, который не удалось отнести к строке', count: stray.count, page: stray.page });
  }

  for (const row of rows) {
    if (!row.ok) {
      reject('ROW_UNREADABLE', 'Строки таблицы, которые не удалось разобрать', row);
      continue;
    }
    if (PENDING_RE.test(row.description)) {
      warn('PENDING_SKIPPED', 'Операции в обработке или заблокированные не импортированы', row.page);
      continue;
    }

    // Движение по счёту берётся только из колонок «Приход», «Расход» и «Комиссия» (валюта счёта).
    // «Сумма операции» может отличаться (скрытая комиссия) или не двигать баланс (зеркальные строки).
    const effects = [row.income, row.expense, row.commission].filter((v) => v !== 0);
    if (effects.length === 0) {
      if (!row.amount) {
        reject('ROW_UNREADABLE', 'Строки таблицы, которые не удалось разобрать', row);
      } else {
        warn('NO_BALANCE_EFFECT', 'Строки без движения по счёту пропущены (зеркальные записи)', row.page);
      }
      continue;
    }
    if (effects.length > 1 || row.income < 0 || row.expense > 0 || row.commission > 0) {
      reject('MIXED_ROW', 'Строки с несколькими движениями или неожиданным знаком', row);
      continue;
    }

    let direction;
    let cents;
    if (row.income > 0) { direction = 'Credit'; cents = row.income; }
    else if (row.expense < 0) { direction = 'Debit'; cents = -row.expense; }
    else { direction = 'Debit'; cents = -row.commission; }

    if (row.currency && row.accountCurrency && row.currency !== row.accountCurrency) {
      reject('CURRENCY_CONVERSION', 'Операции с конвертацией валюты не поддерживаются', row);
      continue;
    }
    const currency = row.accountCurrency || row.currency || defaultCurrency;
    const accountId = accountByCurrency.get(currency);
    if (!accountId) {
      reject('UNSUPPORTED_CURRENCY', 'Валюта операции без счёта в шапке выписки', row);
      continue;
    }

    const type = classify(row.description, direction);
    if (!type) {
      unrecognized += 1;
      unmapped.push({ sourceRowNumber: row.n, sourceOperationType: row.description.slice(0, 80) });
      continue;
    }

    parsed.push({
      bank: BANK,
      accountId,
      date: toIsoDate(row.date),
      time: null,
      amount: formatCents(cents),
      currency,
      direction,
      type,
      description: row.description,
      sourceTransactionId: /Референс операции:\s*([A-Za-z0-9]+)/.exec(row.description)?.[1] ?? null,
    });
  }

  const warnings = [...counters.entries()].map(([code, { message, count, page }]) => ({
    code: code.startsWith('STRAY_TEXT') ? 'STRAY_TEXT' : code,
    message: `${message}: ${count}`,
    ...(page ? { page } : {}),
  }));

  // Счета из шапки, тенговый первым (порядок шапки; у Halyk KZT идёт первым).
  const accounts = [...info.accounts]
    .sort((a, b) => (b.currency === 'KZT') - (a.currency === 'KZT'))
    .map(({ currency, accountNumber }) => {
      const t = totals.find((x) => x.currency === currency);
      const opening = info.opening?.[currency] ?? null;
      const closing = info.closing?.[currency] ?? null;
      return {
        currency,
        accountNumber,
        closingBalance: formatCents(closing),
        expected: {
          openingBalance: formatCents(opening),
          closingBalance: formatCents(closing),
          totalCredit: totals.length ? formatCents(t?.income ?? 0) : null,
          // Списания включают комиссию: операция-комиссия тоже Debit.
          totalDebit: totals.length ? formatCents(-((t?.expense ?? 0) + (t?.commission ?? 0))) : null,
        },
      };
    });
  const main = accounts[0];

  const expected = {
    ...main.expected,
    periodStart: info.periodStart,
    periodEnd: info.periodEnd,
    unrecognizedRowCount: unrecognized,
  };
  if (main.expected.openingBalance === null) {
    Object.assign(expected, { summaryMismatches: [], summaryMissing: totals.length === 0, reconciliationComplete: false });
  }

  return {
    parsed,
    info: {
      accountNumber: main.accountNumber,
      periodStart: info.periodStart,
      periodEnd: info.periodEnd,
      closingBalance: main.closingBalance,
      ...(info.cardMask ? { cardMask: info.cardMask } : {}),
      parserVersion: PARSER_VERSION,
      accounts,
    },
    expected,
    unmapped,
    warnings,
    accounts,
  };
}
