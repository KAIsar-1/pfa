// Загрузка правил из файла: кодировка, разбор CSV, перевод старых категорий. Данные выдуманы.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeFile, groupRuleFile, guessTarget, parseRuleFile, ruleChanges } from '../js/rule-file.js';

const CATEGORIES = [{ CategoryID: 'cafe', Name: 'Кафе', Type: 'Expense', IsActive: true }, { CategoryID: 'hobby', Name: 'Хобби', Type: 'Expense', IsActive: true }];

test('файл: UTF-8 с BOM и Windows-1251 читаются одинаково', () => {
  const utf = new TextEncoder().encode('﻿КОФЕ;Кофе;');
  const cp = Uint8Array.from([0xca, 0xce, 0xd4, 0xc5, 0x3b, 0xca, 0xee, 0xf4, 0xe5, 0x3b]);
  assert.equal(decodeFile(utf), 'КОФЕ;Кофе;');
  assert.equal(decodeFile(cp), 'КОФЕ;Кофе;');
});

test('разбор: заголовок, кавычки, запятая как разделитель, пустые строки', () => {
  assert.deepEqual(parseRuleFile('Текст;Категория;Отметка\r\n"A;B ""C""";Кафе;\r\n\r\nDEF;Хобби'), [
    { line: 2, pattern: 'A;B "C"', oldName: 'Кафе', mark: '' }, { line: 4, pattern: 'DEF', oldName: 'Хобби', mark: '' },
  ]);
  assert.deepEqual(parseRuleFile('X Y Z,Кафе,Перевод').map((row) => row.mark), ['Перевод']);
});

test('перевод категорий: словарь, отметка, своя категория с тем же названием, неизвестная', () => {
  assert.deepEqual(guessTarget('Доставка еды', ''), { kind: 'Expense', name: 'Кафе' });
  assert.deepEqual(guessTarget('Вознограждение', ''), { kind: 'Income', name: 'Премия и бонусы' });
  assert.deepEqual(guessTarget('Депозит', ''), { kind: 'Transfer', name: '' });
  assert.deepEqual(guessTarget('Что угодно', ' Перевод '), { kind: 'Transfer', name: '' });
  assert.deepEqual(guessTarget('Разное', 'Возврат'), { kind: 'Skip', name: '' });
  assert.deepEqual(guessTarget('хобби', '', CATEGORIES), { kind: 'Expense', name: 'Хобби' });
  assert.deepEqual(guessTarget('Неизвестно', '', CATEGORIES), { kind: '', name: '' });
});

test('группы и изменения: короткий текст, повтор и уже записанное правило пропускаются', () => {
  const rows = parseRuleFile('LAVKA;Кофе;\nlavka;Кафе;\nAB;Кафе;\nOLD SHOP;Магазин;\nFRIEND;Друзья;Перевод');
  const groups = groupRuleFile(rows, { categories: CATEGORIES, rules: [{ pattern: 'OLD SHOP', type: 'Expense' }] });
  const skips = Object.fromEntries(groups.flatMap((group) => group.rows.map((row) => [row.pattern, row.skip])));
  assert.deepEqual(skips, { LAVKA: '', lavka: 'повтор', AB: 'короткий текст', 'OLD SHOP': 'правило уже есть', FRIEND: '' });
  const changes = ruleChanges(groups, new Map([['кафе', 'cafe']]));
  assert.deepEqual(changes.map(({ next }) => [next.pattern, next.type, next.categoryId]), [['FRIEND', 'Transfer', 'TRANSFER'], ['LAVKA', 'Expense', 'cafe']]);
});
