// Адаптер выписки ForteBank («Выписка по карточному счету») в формат PFA.
import { parseForteStatement, statementText } from './forte.js';

export const BANK = 'Forte';

const PARSER_VERSION = 'forte-card/1.0';

// Название банка в тексте выписки есть только в нижнем колонтитуле последней
// страницы (на первой странице логотип — картинка), поэтому detect читает все страницы.
// Название банка само по себе не годится: оно бывает в описании чужих переводов,
// поэтому нужны и заголовок, и реквизиты банка.
const TITLE_RE = /Выписка по карточному счету/i;
const BANK_RE = /IRTYKZKA|«\s*ForteBank\s*»/i;

// Что в колонке «Описание» -> тип PFA в зависимости от знака суммы.
// Пары, которых здесь нет, не угадываются: строка уходит в unmapped.
// Подтверждено владельцем: «Пополнение счета» — Transfer; «Списание» (погашение кредита) — Expense.
// ПОДТВЕРДИТЬ У ВЛАДЕЛЬЦА: «Покупка бонусами» и «Платеж» со знаком «+» (компенсация бонусами) — Refund.
const TYPE_MAP = new Map([
  ['покупка', { Debit: 'Expense' }],
  ['покупка бонусами', { Credit: 'Refund' }],
  ['платеж', { Debit: 'Expense', Credit: 'Refund' }],
  ['пополнение счета', { Credit: 'Transfer' }],
  ['перевод', { Debit: 'Transfer', Credit: 'Transfer' }],
  ['списание', { Debit: 'Expense' }],
  ['комиссия', { Debit: 'Expense' }],
]);

// Отложенные операции не возвращаются в parsed, только счётчик в предупреждении.
// Слова ищутся целиком: «холд» не должен срабатывать на «ХОЛДИНГ» в названии контрагента.
const PENDING_RE = /в обработке|(^|[^а-яё])(холд|заблокирован[а-яё]*)($|[^а-яё])|\bhold\b/i;

function typeKey(label) {
  return label.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

export function detect(pages) {
  try {
    const text = statementText(pages);
    return TITLE_RE.test(text) && BANK_RE.test(text);
  } catch {
    return false;
  }
}

export function parse(pages) {
  const { header, rows, strayLines } = parseForteStatement(pages);

  const parsed = [];
  const unmapped = [];
  const warnings = [];
  let unrecognizedRowCount = strayLines;
  let heldCount = 0;
  let foreignCount = 0;
  let zeroCount = 0;

  rows.forEach((row, index) => {
    const sourceRowNumber = index + 1;

    if (row.problems.length > 0) {
      unrecognizedRowCount += 1;
      return;
    }
    if (PENDING_RE.test(`${row.typeLabel} ${row.details}`)) {
      heldCount += 1;
      return;
    }
    if (row.amount.currency !== header.currency) {
      foreignCount += 1;
      unrecognizedRowCount += 1;
      return;
    }

    if (/^0+\.00$/.test(row.amount.value)) {
      zeroCount += 1;
      return;
    }

    const direction = row.amount.negative ? 'Debit' : 'Credit';
    const byDirection = TYPE_MAP.get(typeKey(row.typeLabel));
    const type = byDirection && byDirection[direction];
    if (!type) {
      unmapped.push({
        sourceRowNumber,
        sourceOperationType: byDirection ? `${row.typeLabel} (${direction})` : row.typeLabel,
      });
      unrecognizedRowCount += 1;
      return;
    }

    const parts = [row.details, row.fx ? `(${row.fx})` : ''].filter(Boolean).join(' ');
    parsed.push({
      bank: BANK,
      accountId: header.accountNumber,
      date: row.date,
      time: null,
      amount: row.amount.value,
      currency: row.amount.currency,
      direction,
      type,
      description: parts ? `${row.typeLabel}: ${parts}` : row.typeLabel,
      sourceTransactionId: null,
    });
  });

  // «Доступно» берём как остаток на конец, только если он на дату конца периода.
  let closingBalance;
  if (header.available) {
    if (header.available.date === header.periodEnd && header.available.currency === header.currency) {
      closingBalance = header.available.amount;
    } else {
      warnings.push({
        code: 'BALANCE_DATE_MISMATCH',
        message: 'Остаток в шапке указан не на дату конца периода, он не используется для сверки.',
      });
    }
  }

  if (unrecognizedRowCount > 0) {
    warnings.push({
      code: 'UNRECOGNIZED_ROWS',
      message: `Строк, которые не удалось разобрать или отнести к типу: ${unrecognizedRowCount}.`,
    });
  }
  if (foreignCount > 0) {
    warnings.push({
      code: 'UNSUPPORTED_CURRENCY',
      message: `Операций в валюте, которой нет среди счетов шапки: ${foreignCount}.`,
    });
  }
  if (heldCount > 0) {
    warnings.push({
      code: 'HELD_OPERATIONS',
      message: `Операций в обработке или заблокированных, не импортированы: ${heldCount}.`,
    });
  }
  if (zeroCount > 0) {
    warnings.push({
      code: 'ZERO_AMOUNT_SKIPPED',
      message: `Строк с нулевой суммой пропущено: ${zeroCount}.`,
    });
  }
  if (rows.length === 0) {
    warnings.push({ code: 'NO_OPERATIONS', message: 'В выписке не найдено ни одной операции.' });
  }
  warnings.push({
    code: 'NO_RECONCILIATION_DATA',
    message: 'В выписке нет остатка на начало периода и итогов по поступлениям и списаниям: сверка по данным выписки невозможна.',
  });

  const info = {
    accountNumber: header.accountNumber,
    periodStart: header.periodStart,
    periodEnd: header.periodEnd,
    parserVersion: PARSER_VERSION,
  };
  if (closingBalance !== undefined) info.closingBalance = closingBalance;

  return {
    parsed,
    info,
    expected: {
      openingBalance: null,
      closingBalance: closingBalance ?? null,
      totalDebit: null,
      totalCredit: null,
      periodStart: header.periodStart,
      periodEnd: header.periodEnd,
      unrecognizedRowCount,
      summaryMismatches: [],
      summaryMissing: true,
      reconciliationComplete: false,
    },
    unmapped,
    warnings,
  };
}
