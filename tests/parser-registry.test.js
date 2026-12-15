// Контракт парсеров из parsers/registry.js (docs/PARSER-SPEC.md, п. 3 и 8).
// Новый банк в списке проверяется здесь автоматически.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PARSERS, pickParser, FALLBACK } from '../parsers/registry.js';

const page = (text) => [{ pageNumber: 1, items: [{ str: text, width: 100, height: 8, transform: [1, 0, 0, 1, 20, 800] }] }];
// Шапки выписок, которые парсеры уже знают: новый парсер не должен их перехватывать.
const KNOWN = { Kaspi: page('Выписка по Kaspi Gold за период'), Freedom: page('АО «Фридом Банк Казахстан» Выписка по карте Super Card') };

test('каждый парсер выполняет контракт: BANK, detect, parse', () => {
  assert.ok(PARSERS.length >= 2);
  const banks = new Set();
  for (const parser of PARSERS) {
    assert.equal(typeof parser.BANK, 'string', 'BANK — строка');
    assert.ok(parser.BANK.trim(), 'BANK не пустой');
    assert.ok(!banks.has(parser.BANK), `BANK «${parser.BANK}» повторяется`);
    banks.add(parser.BANK);
    assert.equal(typeof parser.detect, 'function', `${parser.BANK}: detect`);
    assert.equal(typeof parser.parse, 'function', `${parser.BANK}: parse`);
    assert.equal(parser.detect([]), false, `${parser.BANK}: пустой PDF не узнаёт`);
  }
});

test('выписку узнаёт ровно один парсер', () => {
  for (const [bank, pages] of Object.entries(KNOWN)) {
    const hits = PARSERS.filter((parser) => parser.detect(pages)).map((parser) => parser.BANK);
    assert.deepEqual(hits, [bank], `выписку ${bank} узнали: ${hits.join(', ')}`);
    assert.equal(pickParser(pages).BANK, bank);
  }
});

test('неизвестный банк: запасной парсер, он остановит импорт понятной ошибкой', () => {
  assert.equal(pickParser(page('Выписка какого-то банка')), FALLBACK);
  assert.throws(() => FALLBACK.parse(page('Выписка какого-то банка')));
});

test('новый парсер в списке подхватывается без правки экрана импорта', () => {
  const fake = { BANK: 'TestBank', detect: (pages) => pages[0]?.items[0]?.str.includes('TESTBANK'), parse: () => 'ok' };
  assert.equal(pickParser(page('TESTBANK statement'), [...PARSERS, fake]), fake);
});
