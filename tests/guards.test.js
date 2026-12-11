// W26 (H3): ограждения для публикации. Статическая проверка исходников приложения:
// запись в таблицу только литералами, никакого HTML из строк и исполнения строк как кода.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function sources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(rel));
    else if (/\.(m?js)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

// Код, который попадает в браузер (vendor/pdfjs проверяется хешами в pdfjs-vendor.test.js).
const APP = [...sources('js'), ...sources('ui'), ...sources('parsers')].filter((rel) => rel !== 'js/pdf-loader.mjs');
const code = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')        // блочные комментарии
  .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1'); // строчные комментарии (не трогая http://)

test('исходники приложения найдены', () => {
  assert.ok(APP.length >= 20, APP.join(', '));
  assert.ok(APP.includes('js/sheets-api.js') && APP.includes('ui/import-section.js'));
});

test('нет вставки HTML из строк и исполнения строк как кода', () => {
  const banned = [
    [/\.innerHTML\b/, 'innerHTML'], [/\.outerHTML\b/, 'outerHTML'], [/insertAdjacentHTML/, 'insertAdjacentHTML'],
    [/document\.write/, 'document.write'], [/\beval\s*\(/, 'eval'], [/new\s+Function\s*\(/, 'new Function'],
    [/setTimeout\s*\(\s*['"`]/, 'setTimeout со строкой'], [/setInterval\s*\(\s*['"`]/, 'setInterval со строкой'],
    [/setAttribute\s*\(\s*['"]on/i, 'обработчик через setAttribute'], [/createContextualFragment|DOMParser/, 'разбор HTML'],
    [/srcdoc/, 'srcdoc'], [/javascript:/i, 'javascript: URL'],
  ];
  const found = [];
  for (const rel of APP) {
    const text = code(rel);
    for (const [pattern, name] of banned) if (pattern.test(text)) found.push(`${rel}: ${name}`);
  }
  assert.deepEqual(found, []);
});

test('запись в Google Таблицу только литералами: RAW, без USER_ENTERED и формул', () => {
  const found = [];
  for (const rel of APP) {
    const text = code(rel);
    if (/USER_ENTERED/.test(text)) found.push(`${rel}: USER_ENTERED`);
    if (/formulaValue/.test(text)) found.push(`${rel}: formulaValue`);
    for (const match of text.matchAll(/valueInputOption\s*[=:]\s*['"]?(\w+)/g)) {
      if (match[1] !== 'RAW') found.push(`${rel}: valueInputOption=${match[1]}`);
    }
  }
  assert.deepEqual(found, []);
  const api = code('js/sheets-api.js');
  assert.match(api, /valueInputOption=RAW/, 'обновление строк — RAW');
  assert.match(api, /userEnteredValue: \{ stringValue: String\(value\) \}/, 'appendCells пишет текст как stringValue');
});

test('сеть только к Google: в исходниках нет других адресов https://', () => {
  // www.googleapis.com — только строка scope OAuth в js/auth.js, запросов туда нет (CSP их и не разрешает).
  // docs.google.com — только образец ссылки в поле «Ссылка на Google Таблицу» (W27), запросов туда нет.
  const allowed = new Set(['https://sheets.googleapis.com', 'https://www.googleapis.com', 'https://accounts.google.com', 'https://docs.google.com']);
  const found = [];
  // js/config.js — локальные настройки (адрес сайта); его закоммиченную версию проверяет config-committed.test.js.
  for (const rel of APP.filter((file) => file !== 'js/config.js')) {
    for (const match of code(rel).matchAll(/https:\/\/[a-z0-9.-]+/gi)) if (!allowed.has(match[0])) found.push(`${rel}: ${match[0]}`);
  }
  assert.deepEqual(found, []);
});

test('приложение ничего не пишет в адрес страницы, кроме раздела (#import и т. п.)', () => {
  const found = [];
  for (const rel of APP) {
    const text = code(rel);
    if (/history\.(pushState|replaceState)/.test(text)) found.push(`${rel}: history`);
    if (/location\.(search|href)\s*=(?!=)/.test(text)) found.push(`${rel}: location`);
  }
  assert.deepEqual(found, []);
});
