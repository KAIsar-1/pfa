import { DIRECTION, TYPE } from './types.js';

export class NormalizationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NormalizationError';
  }
}

const VALID_DIRECTIONS = new Set(Object.values(DIRECTION));
const VALID_TYPES = new Set(Object.values(TYPE));

/**
 * Сумма -> целое число минимальных единиц (тиыны). Без float-арифметики.
 * allowZero нужен для остатков на счёте; для суммы операции ноль недопустим.
 */
export function parseMinor(value, { allowZero = false } = {}) {
  const s = String(value ?? '')
    .normalize('NFKC')
    // W11: типографские минусы (U+2212, U+2012, U+2013, U+2014, U+FE63, U+FF0D) — это минус,
    // а не символ валюты: иначе отрицательное значение молча стало бы положительным.
    .replace(/[\u2212\u2012\u2013\u2014\ufe63\uff0d]/g, '-')
    .replace(/[\s\u00a0\u202f]/g, '')   // пробелы и неразрывные пробелы
    .replace(/[^\d.,-]/g, '')           // символы валют (₸, KZT и т.п.)
    .replace(',', '.');

  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) {
    throw new NormalizationError(`Некорректная сумма: "${value}"`);
  }
  if (s.startsWith('-')) {
    throw new NormalizationError(`Сумма должна быть положительной: "${value}"`);
  }

  const [whole, frac = ''] = s.split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor) || (minor === 0 && !allowZero)) {
    throw new NormalizationError(`Сумма должна быть больше нуля: "${value}"`);
  }
  return minor;
}

/** Сумма операции: строго больше нуля. */
export function toMinorUnits(value) {
  return parseMinor(value);
}

/** "30.11.2026" | "30.11.26" | "2026-11-30" -> "2026-11-30" */
export function normalizeDate(value) {
  const s = String(value ?? '').trim();
  let y, m, d;

  let match = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/);
  if (match) {
    [, d, m, y] = match;
    if (y.length === 2) y = `20${y}`;
  } else if ((match = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
    [, y, m, d] = match;
  } else {
    throw new NormalizationError(`Некорректная дата: "${value}"`);
  }

  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso) {
    throw new NormalizationError(`Несуществующая дата: "${value}"`);
  }
  return iso;
}

/** "9:05" | "09:05:30" -> "09:05:00" | "09:05:30"; пустое -> null */
export function normalizeTime(value) {
  if (value == null || String(value).trim() === '') return null;
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) throw new NormalizationError(`Некорректное время: "${value}"`);
  const [, h, m, sec = '00'] = match;
  if (Number(h) > 23 || Number(m) > 59 || Number(sec) > 59) {
    throw new NormalizationError(`Некорректное время: "${value}"`);
  }
  return `${h.padStart(2, '0')}:${m}:${sec}`;
}

/** Нижний регистр, Unicode NFKC, без пунктуации, цифры и идентификаторы сохраняются. */
export function normalizeDescription(value) {
  return String(value ?? '')
    .replace(/№/g, ' ')                 // NFKC превращает "№" в "No" и склеивает с номером
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {import('./types.js').ParsedTransaction} raw @returns {import('./types.js').NormalizedTransaction} */
export function normalizeTransaction(raw) {
  const direction = raw.direction;
  if (!VALID_DIRECTIONS.has(direction)) {
    throw new NormalizationError(`Некорректное направление: "${direction}"`);
  }
  if (!VALID_TYPES.has(raw.type)) {
    throw new NormalizationError(`Некорректный тип операции: "${raw.type}"`);
  }
  const currency = String(raw.currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new NormalizationError(`Некорректная валюта: "${raw.currency}"`);
  }
  const sourceId = String(raw.sourceTransactionId ?? '').trim();

  return {
    bank: String(raw.bank ?? '').trim(),
    accountId: String(raw.accountId ?? '').trim(),
    date: normalizeDate(raw.date),
    time: normalizeTime(raw.time),
    amountMinor: toMinorUnits(raw.amount),
    currency,
    direction,
    type: raw.type,
    description: String(raw.description ?? ''),
    normalizedDescription: normalizeDescription(raw.description),
    sourceTransactionId: sourceId === '' ? null : sourceId,
  };
}

/** Строка, которая хешируется. Порядок полей фиксирован (ТЗ, п. 8.2). */
export function canonicalPayload(tx) {
  return JSON.stringify({
    bank: tx.bank.toLowerCase(),
    accountId: tx.accountId,
    date: tx.date,
    time: tx.time,
    amount: tx.amountMinor,
    currency: tx.currency,
    direction: tx.direction,
    normalizedDescription: tx.normalizedDescription,
    sourceTransactionId: tx.sourceTransactionId,
  });
}

/** SHA-256 (hex) от канонической строки. Web Crypto работает и в браузере, и в Node 20+. */
export async function computeFingerprint(tx) {
  const bytes = new TextEncoder().encode(canonicalPayload(tx));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
