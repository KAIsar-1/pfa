// Контракт данных: так выглядит одна операция на выходе парсера (ТЗ, раздел 7).
// Парсер банка отдаёт ParsedTransaction[], остальные модули работают только с этим форматом.

export const DIRECTION = Object.freeze({ DEBIT: 'Debit', CREDIT: 'Credit' });

export const TYPE = Object.freeze({
  EXPENSE: 'Expense',
  INCOME: 'Income',
  TRANSFER: 'Transfer',
  REFUND: 'Refund',
  INVESTMENT: 'Investment',
});

/**
 * Сырая операция, как её отдаёт парсер.
 * @typedef {Object} ParsedTransaction
 * @property {string} bank                      Например "Kaspi"
 * @property {string} accountId
 * @property {string} date                      "30.11.2026", "30.11.26" или "2026-11-30"
 * @property {string|null} [time]               "HH:MM" или "HH:MM:SS"
 * @property {string|number} amount             Положительная сумма: 12500, "12 500,50"
 * @property {string} currency                  ISO-код: "KZT"
 * @property {'Debit'|'Credit'} direction
 * @property {string} type                      Одно из TYPE
 * @property {string} description               Исходное описание
 * @property {string|null} [sourceTransactionId] ID из банка; если нет — null, не придумывать
 */

/**
 * Нормализованная операция (результат normalizer.js).
 * @typedef {Object} NormalizedTransaction
 * @property {string} bank
 * @property {string} accountId
 * @property {string} date                      ISO: "2026-11-30"
 * @property {string|null} time                 "HH:MM:SS" или null
 * @property {number} amountMinor               Сумма в минимальных единицах (тиыны), целое
 * @property {string} currency
 * @property {'Debit'|'Credit'} direction
 * @property {string} type
 * @property {string} description               Исходное описание без изменений
 * @property {string} normalizedDescription
 * @property {string|null} sourceTransactionId
 */
