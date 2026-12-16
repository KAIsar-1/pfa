import { pagesText } from './text.js';
import { readHomeCredit, formatCents, toIsoDate } from './homecredit.js';

export const BANK = 'Home Credit';

/** Только по шапке: БИК и название банка в подвале каждой страницы. */
export function detect(pages) {
  if (!Array.isArray(pages) || !pages.length) return false;
  const head = pagesText(pages.slice(0, 1));
  return /INLMKZKA/.test(head) && /Home Credit Bank/i.test(head);
}

// Тип определяется по категории банка (мелкая строка под описанием) и началу описания.
// Первое совпадение. Нет совпадения — unmapped. Категория и описание в нижнем регистре, «ё» → «е».
const TYPE_RULES = [
  [(c) => c === 'покупки и траты', 'Expense'],
  [(c, d) => c === 'прочие' && /^(вознаграждение|штраф|комиссия|плата)/.test(d), 'Expense'],
  [(c) => c === 'исходящие переводы', 'Transfer'],
  // Перевод между картами (в описании «Пополнение с карты <продукт> *NNNN») — Transfer без подтверждения.
  [(c, d) => c === 'пополнения' && /^пополнение с карты/.test(d), 'Transfer'],
  // Пополнение с карты другого банка — перевод между своими картами (решение владельца).
  [(c, d) => c === 'пополнения' && /^с карты другого банка/.test(d), 'Transfer'],
];

const DEBIT_TYPES = new Set(['Expense', 'Investment']);
const CREDIT_TYPES = new Set(['Income', 'Refund']);

// Операции «в обработке», «заблокировано», «холд» не возвращаются, только счётчик в предупреждении.
// Слова ищутся целиком: «холд» не должен срабатывать на «ХОЛДИНГ» в названии контрагента.
const PENDING_RE = /в обработке|(^|[^а-яё])(холд|заблокирован[а-яё]*)($|[^а-яё])/i;

const normalize = (text) => (text ?? '').toLowerCase().replace(/ё/g, 'е');

function classify(category, description, direction) {
  const c = normalize(category);
  const d = normalize(description);
  const rule = TYPE_RULES.find(([test]) => test(c, d));
  if (!rule) return null;
  const type = rule[1];
  if (DEBIT_TYPES.has(type) && direction !== 'Debit') return null;
  if (CREDIT_TYPES.has(type) && direction !== 'Credit') return null;
  return type;
}

export function parse(pages) {
  const { info, rows, strays } = readHomeCredit(pages);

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
    if (PENDING_RE.test(`${row.description} ${row.category ?? ''}`)) {
      warn('PENDING_SKIPPED', 'Операции в обработке или заблокированные не импортированы', row.page);
      continue;
    }
    if (!row.currency) {
      reject('UNSUPPORTED_CURRENCY', 'Валюта операции не поддерживается', row);
      continue;
    }
    const type = classify(row.category, row.description, row.direction);
    if (!type) {
      unrecognized += 1;
      unmapped.push({ sourceRowNumber: row.n, sourceOperationType: `${row.category ?? '—'}: ${row.description}`.slice(0, 80) });
      continue;
    }
    parsed.push({
      bank: BANK,
      accountId: info.iban,
      date: toIsoDate(row.date),
      time: row.time,
      amount: formatCents(row.cents),
      currency: row.currency,
      direction: row.direction,
      type,
      description: row.description,
      sourceTransactionId: null,
    });
  }

  const isCredit = info.product === 'credit';
  if (isCredit) {
    counters.set('AVAILABLE_NOT_BALANCE', {
      message: 'Кредитная карта: в выписке доступная сумма, а не остаток. Сверка идёт по доступной сумме, долг считается по кредитному лимиту из карточки счёта',
      count: 1,
    });
  }
  // Для дебетовой карты доступный остаток на дату выписки совпадает с остатком на конец периода.
  // У кредитки это доступная сумма (лимит − долг). Решение владельца (16.12.2026): она и записывается
  // как остаток выписки. Для сверки цепочкой лимит сокращается: доступная прошлой + поступления − списания
  // = доступная этой. Долг на экране = доступная − лимит, лимит вводится в карточке счёта.
  const closingBalance = info.available ? formatCents(info.available.cents) : null;

  const warnings = [...counters.entries()].map(([code, { message, count, page }]) => ({
    code: code.startsWith('STRAY_TEXT') ? 'STRAY_TEXT' : code,
    message: count > 1 ? `${message}: ${count}` : message,
    ...(page ? { page } : {}),
  }));

  return {
    parsed,
    info: {
      accountNumber: info.iban,
      periodStart: info.periodStart,
      periodEnd: info.periodEnd,
      closingBalance,
      ...(isCredit && info.available ? { availableAmount: formatCents(info.available.cents) } : {}),
      ...(info.cardMask ? { cardMask: info.cardMask } : {}),
      parserVersion: `homecredit-${info.product}/1.0`,
    },
    // В выписке нет ни остатка на начало, ни итогов: сверять нечего (п. 6.4 ТЗ, как у Freedom).
    expected: {
      openingBalance: null,
      closingBalance,
      totalDebit: null,
      totalCredit: null,
      periodStart: info.periodStart,
      periodEnd: info.periodEnd,
      unrecognizedRowCount: unrecognized,
      summaryMismatches: [],
      summaryMissing: true,
      reconciliationComplete: false,
    },
    unmapped,
    warnings,
  };
}
