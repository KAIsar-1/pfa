import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toMinorUnits, normalizeDate, normalizeTime, normalizeDescription,
  normalizeTransaction, computeFingerprint, NormalizationError,
} from '../js/normalizer.js';

const raw = {
  bank: 'Kaspi', accountId: 'kaspi-gold-1', date: '15.11.26', time: null,
  amount: '12 500,00 ₸', currency: 'kzt', direction: 'Debit', type: 'Expense',
  description: '  MAGNUM  Cash&Carry,  Астана ', sourceTransactionId: null,
};

test('суммы переводятся в тиыны без float-ошибок', () => {
  assert.equal(toMinorUnits('12 500,50'), 1250050);
  assert.equal(toMinorUnits(4.35), 435);
  assert.equal(toMinorUnits('0,1'), 10);
  assert.equal(toMinorUnits('4 482 832 ₸'), 448283200);
});

test('сверка остатка на синтетических значениях', () => {
  const result = toMinorUnits('432,10') + toMinorUnits('234,56') - toMinorUnits('345,67');
  assert.equal(result, toMinorUnits('320,99'));
});

test('некорректные и неположительные суммы отклоняются', () => {
  for (const bad of ['', 'abc', '-100', '0', '12,345', null]) {
    assert.throws(() => toMinorUnits(bad), NormalizationError, `ожидалась ошибка для ${bad}`);
  }
});

test('даты приводятся к ISO, несуществующие отклоняются', () => {
  assert.equal(normalizeDate('30.11.2026'), '2026-11-30');
  assert.equal(normalizeDate('05.01.26'), '2026-01-05');
  assert.equal(normalizeDate('2026-11-30'), '2026-11-30');
  assert.throws(() => normalizeDate('31.02.2026'), NormalizationError);
  assert.throws(() => normalizeDate('мусор'), NormalizationError);
});

test('время', () => {
  assert.equal(normalizeTime('9:05'), '09:05:00');
  assert.equal(normalizeTime(null), null);
  assert.throws(() => normalizeTime('25:00'), NormalizationError);
});

test('описание: регистр, пробелы, пунктуация, цифры сохраняются', () => {
  assert.equal(normalizeDescription('  MAGNUM  Cash&Carry,  Астана '), 'magnum cash carry астана');
  assert.equal(normalizeDescription('Перевод №12345'), 'перевод 12345');
});

test('normalizeTransaction: пустой sourceTransactionId -> null, исходное описание сохраняется', () => {
  const tx = normalizeTransaction({ ...raw, sourceTransactionId: '  ' });
  assert.equal(tx.sourceTransactionId, null);
  assert.equal(tx.currency, 'KZT');
  assert.equal(tx.amountMinor, 1250000);
  assert.equal(tx.description, raw.description);
});

test('fingerprint детерминирован и не зависит от форматирования входа', async () => {
  const a = await computeFingerprint(normalizeTransaction(raw));
  const b = await computeFingerprint(normalizeTransaction({
    ...raw, date: '2026-11-15', amount: 12500, description: 'magnum cash&carry астана',
  }));
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);

  const reclassified = await computeFingerprint(normalizeTransaction({ ...raw, type: 'Income' }));
  assert.equal(reclassified, a, 'изменение только Type не должно менять Fingerprint');
});

test('устаревший тип CashWithdrawal не принимается контрактом', () => {
  assert.throws(() => normalizeTransaction({ ...raw, type: 'CashWithdrawal' }), NormalizationError);
});

test('fingerprint меняется при изменении значимых полей, кроме Type', async () => {
  const base = await computeFingerprint(normalizeTransaction(raw));
  const variants = [
    { amount: 12501 }, { date: '16.11.26' }, { direction: 'Credit' },
    { accountId: 'other' }, { description: 'другое' }, { sourceTransactionId: 'X1' },
  ];
  for (const v of variants) {
    const fp = await computeFingerprint(normalizeTransaction({ ...raw, ...v }));
    assert.notEqual(fp, base, `fingerprint не изменился для ${JSON.stringify(v)}`);
  }
});

test('W11: parseMinor считает типографский минус минусом, а не удаляет его', async () => {
  const { parseMinor } = await import('../js/normalizer.js');
  for (const minus of ['−', '‒', '–', '—', '﹣', '－', '-']) {
    assert.throws(() => parseMinor(`${minus}5,00`, { allowZero: true }), NormalizationError, `минус U+${minus.codePointAt(0).toString(16)}`);
  }
  assert.equal(parseMinor('5 000,00 ₸'), 500000);
  assert.equal(parseMinor('0,00', { allowZero: true }), 0);
});
