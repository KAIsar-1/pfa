import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'anonymize-fixture.mjs');

function item(str, x, y, width = Math.max(12, str.length * 5)) {
  return { str, width, height: 10, transform: [1, 0, 0, 1, x, y] };
}

function syntheticPages() {
  return [
    {
      pageNumber: 1,
      items: [
        item('Сумма на счете в теңге', 48, 526, 110),
        item('Эквивалент в USD', 213, 526, 87),
        item('Эквивалент в EUR', 376, 526, 87),
        item('₸ 9 999,99', 48, 511, 70),
        item('$ 8 888,88', 213, 511, 70),
        item('€ 7 777,77', 376, 511, 70),
      ],
    },
    {
      pageNumber: 2,
      items: [
        item('Private Person A', 40, 740, 80),
        item('Номер карты:', 327, 740, 80),
        item('*1234', 403, 740, 40),
        item('Private Person Full', 40, 725, 100),
        item('Номер счета:', 327, 725, 80),
        item('KZ12000TEST0000000000', 403, 725, 120),
        item('за период с 01.01.26 по 31.01.26', 40, 700, 250),
        item('Доступно на 31.01.26:', 40, 650, 105),
        item('+ 1 234,56 ₸', 225, 650, 48),
        item('Валюта счета: теңге', 327, 650, 100),
        item('Доступно на 01.01.26', 43, 620, 100),
        item('+ 1 111,11 ₸', 253, 620, 48),
        item('Остаток зарплатных денег', 331, 620, 124),
        item('12 345,67 ₸', 536, 620, 60),
        item('Доступно на 31.01.26', 43, 590, 100),
        item('+ 1 234,56 ₸', 253, 590, 48),
        item('Дата', 40, 500, 25),
        item('Сумма', 150, 500, 40),
        item('Операция', 250, 500, 55),
        item('Детали', 400, 500, 40),
        item('15.01.26', 40, 480, 50),
        item('- 100,00 ₸', 150, 480, 60),
        item('Покупка', 250, 480, 50),
        item('Тестовая операция', 400, 480, 85),
      ],
    },
  ];
}

test('anonymizer replaces every amount in both balance blocks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfa-anonymizer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const input = path.join(dir, 'source.positioned-pages.json');
  const output = path.join(dir, 'anonymized.positioned-pages.json');
  const source = syntheticPages();
  fs.writeFileSync(input, JSON.stringify(source));

  const run = spawnSync(process.execPath, [
    SCRIPT,
    '--input', input,
    '--output', output,
    '--seed', 'balance-regression',
  ], { encoding: 'utf8' });

  assert.equal(run.status, 0, run.stderr || 'anonymizer exited unsuccessfully');
  const result = JSON.parse(fs.readFileSync(output, 'utf8'));
  const serialized = JSON.stringify(result);

  assert.equal(result.length, source.length);
  assert.equal(result.reduce((sum, page) => sum + page.items.length, 0), source.reduce((sum, page) => sum + page.items.length, 0));
  for (const original of ['9 999,99', '8 888,88', '7 777,77', '1 234,56', '1 111,11', '12 345,67']) {
    assert.ok(!serialized.includes(original), `a source balance amount was not replaced`);
  }
  assert.match(serialized, /₸/);
  assert.match(serialized, /\$/);
  assert.match(serialized, /€/);
  assert.ok(!serialized.includes('Private Person A'));
  assert.ok(!serialized.includes('Private Person Full'));
  assert.match(serialized, /Тестовый Клиент/);

  const reportPath = output.replace(/\.json$/i, '.report.json');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.transactionCount, 1);
});
