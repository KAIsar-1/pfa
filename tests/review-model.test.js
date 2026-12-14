// QUEUE-17: какие карточки попадают в «Требуют проверки». Данные выдуманы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toItem, typeChanges, typeOptions } from '../ui/operations-model.js';
import { purchasesFor, reviewCards } from '../ui/review-model.js';
import { REVIEWED } from '../js/change-history.js';

let n = 1;
const T0 = '2026-12-01T09:00:00.000Z';
const op = (TransactionID, o = {}) => toItem({ rowNumber: (n += 1), values: {
  TransactionID, Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'A1', Description: 'Иван И.', Amount: 1000, Currency: 'KZT', Direction: 'Debit', Type: 'Transfer',
  ImportID: 'IMP', Status: 'Confirmed', CreatedAt: T0, UpdatedAt: T0, ...o } });
const income = (id, o = {}) => op(id, { AccountID: 'A2', Direction: 'Credit', Type: 'Income', Description: 'Пополнение', Date: '2026-11-03', ...o });
const imports = [{ ImportID: 'IMP', ImportStatus: 'Completed' }, { ImportID: 'RUN', ImportStatus: 'Processing' }];
const view = (items, context = {}) => reviewCards(items, { imports, ...context }).map((card) => [card.pair ? 'pair' : card.kind, card.ops.map((item) => item.id).join()]);

test('переводы с одним описанием — одна карточка; направления и валюты не смешиваются; крупные сверху', () => {
  assert.deepEqual(view([op('A'), op('B', { Date: '2026-11-05' }), op('C', { Direction: 'Credit' }), op('D', { Currency: 'USD', Amount: 50 }), op('E', { Description: 'Пётр', Amount: 9000 })]),
    [['transfer', 'E'], ['transfer', 'B,A'], ['transfer', 'C'], ['transfer', 'D']]);
});

test('пара: доход на другом счёте, ближайший по дате первым; одна операция — в одной карточке', () => {
  const items = [op('A'), income('B', { Date: '2026-11-04' }), income('C', { Date: '2026-11-02' }), op('D')];
  const cards = reviewCards(items, { imports });
  assert.deepEqual(cards.map((card) => [card.ops.map((x) => x.id).join(), card.options.map((x) => x.id).join()]), [['A,C', 'C,B'], ['D,B', 'B']]);
  assert.deepEqual(view([op('A'), income('B', { AccountID: 'A1' })]), [['transfer', 'A']], 'тот же счёт парой не бывает');
  assert.deepEqual(view([op('A'), income('B', { Date: '2026-11-06' })]), [['transfer', 'A']], 'больше 3 дней');
});

test('ответ «без пары» закрывает карточку; новая выписка второго счёта снова предлагает пару', () => {
  const events = [{ TransactionID: 'A', Field: 'RelationshipStatus', OldValue: '', NewValue: REVIEWED, ChangedAt: '2026-12-05T00:00:00.000Z' }];
  const a = op('A', { RelationshipStatus: REVIEWED, UpdatedAt: '2026-12-09T00:00:00.000Z' });
  assert.deepEqual(view([a], { events }), []);
  assert.deepEqual(view([a, income('B')], { events }), [], 'эту операцию пользователь уже видел');
  assert.deepEqual(view([a, income('B', { CreatedAt: '2026-12-07T00:00:00.000Z' })], { events }), [['pair', 'A,B']]);
});

test('связанные, исключённые и операции незавершённого импорта не спрашиваются', () => {
  assert.deepEqual(view([op('A', { TransferID: 'T' }), op('B', { Status: 'Archived' }), op('C', { ImportID: 'RUN' }), op('D', { UpdatedAt: '' }), op('E', { Type: 'Expense', CategoryID: 'food' })]), []);
});

test('без категории — только расходы; возврат без покупки спрашивается, пока покупка не выбрана или не отмечено, что её нет', () => {
  const buy = op('P', { Type: 'Expense', CategoryID: 'food', Description: 'Магазин' });
  const refund = (o) => op('R', { Type: 'Refund', Direction: 'Credit', Date: '2026-11-09', Description: 'Магазин', ...o });
  assert.deepEqual(view([op('E', { Type: 'Expense' }), income('I')]), [['category', 'E']]);
  assert.deepEqual(view([buy, refund()]), [['refund', 'R']]);
  assert.deepEqual(view([buy, refund({ RelatedTransactionID: 'P' })]), []);
  assert.deepEqual(view([buy, refund({ RelationshipStatus: REVIEWED })]), []);
  assert.deepEqual(view([op('P', { Type: 'Expense', CategoryID: 'food', Status: 'Archived' }), refund({ RelatedTransactionID: 'P' })]), [['refund', 'R']], 'покупку исключили');
});

test('покупки для возврата: похожее описание первым, затем новые; позже возврата не предлагаются', () => {
  const refund = op('R', { Type: 'Refund', Direction: 'Credit', Date: '2026-11-09', Description: 'Магазин Луч' });
  const e = (id, Date, Description) => op(id, { Type: 'Expense', Date, Description });
  assert.deepEqual(purchasesFor(refund, [e('1', '2026-11-08', 'Кафе'), e('2', '2026-11-01', 'Магазин Луч'), e('3', '2026-11-10', 'Магазин Луч'), e('4', '2026-11-03', 'Такси')]).map((x) => x.id), ['2', '1', '4']);
});

test('фильтр по счёту оставляет пару, если выбран любой из её счетов', () => {
  assert.deepEqual(view([op('A'), income('B'), op('C', { AccountID: 'A3', Amount: 5 })], { accounts: new Set(['Kaspi|A2']) }), [['pair', 'A,B']]);
});

test('смена типа: что меняется вместе с ним', () => {
  assert.deepEqual(typeOptions(op('A')), ['Expense', 'Transfer']);
  assert.deepEqual(typeOptions(op('A', { Type: 'Investment' })), []);
  assert.deepEqual(typeChanges(op('A', { Type: 'Expense', CategoryID: 'food' }), 'Transfer'), { Type: 'Transfer', CategoryID: '', RelationshipStatus: REVIEWED });
  assert.deepEqual(typeChanges(op('A', { RelationshipStatus: REVIEWED }), 'Expense'), { Type: 'Expense', RelationshipStatus: '' });
  assert.deepEqual(typeChanges(op('A', { Direction: 'Credit', Type: 'Refund', RelatedTransactionID: 'P' }), 'Income'), { Type: 'Income', RelatedTransactionID: '' });
});

test('5000 операций разбираются быстро', () => {
  const items = Array.from({ length: 5000 }, (_, i) => op(`X${i}`, i % 2 ? { Description: `Имя ${i % 300}`, Amount: i % 50 + 1 } : { Direction: 'Credit', Type: 'Income', AccountID: 'A2', Amount: i % 50 + 1 }));
  const started = performance.now();
  reviewCards(items, { imports });
  const ms = performance.now() - started;
  assert.ok(ms < 3000, `${Math.round(ms)} мс`);
});
