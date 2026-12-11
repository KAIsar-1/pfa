import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { coerceSheetValue, mapSheetRow, mapSheetRows } from '../js/sheets-mapper.js';

test('TRUE/FALSE strings, booleans and numeric flags map to booleans', () => {
  assert.equal(coerceSheetValue('IsActive','TRUE'), true);
  assert.equal(coerceSheetValue('RequiresReview','FALSE'), false);
  assert.equal(coerceSheetValue('IsActive',true), true);
  assert.equal(coerceSheetValue('IsActive','0'), false);
});
test('numeric Sheets strings map to numbers', () => {
  assert.equal(coerceSheetValue('Amount','125000'), 125000);
  assert.equal(coerceSheetValue('Priority','50',{sheetName:'Rules'}), 50);
  assert.equal(coerceSheetValue('Confidence','0.85'), 0.85);
});
test('empty values map to null, except empty Rules.Priority defaults to 50', () => {
  assert.equal(coerceSheetValue('Amount',''), null);
  assert.equal(coerceSheetValue('CategoryID',null), null);
  assert.equal(coerceSheetValue('Priority','',{sheetName:'Rules'}), 50);
});
test('invalid typed values fail closed', () => {
  assert.throws(() => coerceSheetValue('IsActive','yes'), /boolean/i);
  assert.throws(() => coerceSheetValue('Amount','12 KZT'), /числов/i);
});
test('row and rows mapping preserve strings and coerce typed fields', () => {
  assert.deepEqual(mapSheetRow('Rules',{RuleID:'R1',Priority:'',RequiresReview:'TRUE',IsActive:'FALSE'}), {RuleID:'R1',Priority:50,RequiresReview:true,IsActive:false});
  assert.deepEqual(mapSheetRows('Transactions',[{Amount:'125',Description:'Покупка'}]), [{Amount:125,Description:'Покупка'}]);
});

test('BalanceMismatch is a signed integer count of minor currency units, not a boolean', () => {
  assert.equal(coerceSheetValue('BalanceMismatch', '1500'), 1500);
  assert.equal(coerceSheetValue('BalanceMismatch', '-1500'), -1500);
  assert.throws(() => coerceSheetValue('BalanceMismatch', 'TRUE'), /BalanceMismatch/);
});
test('integer fields reject fractions, negatives and unsafe integers', () => {
  for (const [field, value] of [
    ['Amount', '1.5'], ['Amount', '-1'], ['Limit', '2.25'], ['FileSize', '-2'],
    ['ExpectedTransactionCount', '1.2'], ['ImportedCount', '9007199254740992'],
  ]) assert.throws(() => coerceSheetValue(field, value), new RegExp(field));
});
test('MatchScore and Confidence are bounded to 0..1', () => {
  assert.equal(coerceSheetValue('MatchScore', '0.7'), 0.7);
  assert.equal(coerceSheetValue('Confidence', 1), 1);
  for (const [field, value] of [['MatchScore', '-0.1'], ['Confidence', '1.01']]) {
    assert.throws(() => coerceSheetValue(field, value), new RegExp(field));
  }
});

test('Categories.csv is UTF-8 without BOM and exposes CategoryID as the first header', () => {
  const csv = readFileSync(new URL('../seeds/Categories.csv', import.meta.url));
  assert.equal(csv.subarray(0,3).equals(Buffer.from([0xef,0xbb,0xbf])), false);
  assert.equal(csv.toString('utf8').split(/\r?\n/,1)[0].split(',')[0], 'CategoryID');
});

test('date fields reject numeric Google Sheets serial values', () => {
  assert.throws(() => coerceSheetValue('Date', 46350), /Date.*serial/);
  assert.throws(() => coerceSheetValue('ImportDate', 46350), /ImportDate.*serial/);
});


test('BalanceMismatch accepts signed integer minor units, converts string zero, and rejects fractions', () => {
  assert.equal(coerceSheetValue('BalanceMismatch',-1500),-1500);
  assert.equal(coerceSheetValue('BalanceMismatch','-1500'),-1500);
  assert.equal(coerceSheetValue('BalanceMismatch','0'),0);
  assert.throws(()=>coerceSheetValue('BalanceMismatch',1.5),/BalanceMismatch/);
  assert.throws(()=>coerceSheetValue('BalanceMismatch','1.5'),/BalanceMismatch/);
});
