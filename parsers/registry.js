// Список парсеров выписок (docs/PARSER-SPEC.md, п. 11).
// Новый банк: положить parsers/<bank>.js и parsers/<bank>-adapter.js и добавить сюда одну строку импорта
// и имя в PARSERS. Адаптер экспортирует BANK, detect(pages) и parse(pages).
// Приложение берёт первый парсер, чей detect ответил «да»; порядок важен только при совпадении фраз.
import * as kaspi from './kaspi-gold-adapter.js';
import * as freedom from './freedom-adapter.js';
import * as halyk from './halyk-adapter.js';
import * as homecredit from './homecredit-adapter.js';
import * as forte from './forte-adapter.js';

export const PARSERS = Object.freeze([kaspi, freedom, halyk, homecredit, forte]);

// Если ни один парсер не узнал выписку, как раньше пробуем Kaspi Gold: он остановит импорт
// понятной ошибкой «Не удалось прочитать данные шапки выписки».
export const FALLBACK = kaspi;

export function pickParser(pages, parsers = PARSERS) {
  return parsers.find((parser) => parser.detect(pages)) ?? FALLBACK;
}
