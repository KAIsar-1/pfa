// W25 (H2): политика безопасности страниц задаётся через <meta> (GitHub Pages не даёт своих заголовков).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const html = (name) => fs.readFileSync(new URL(name, new URL('..', import.meta.url)), 'utf8');

function csp(page) {
  const match = html(page).match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(match, `${page}: есть CSP`);
  return Object.fromEntries(match[1].split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
}

for (const page of ['index.html', 'import.html']) {
  test(`${page}: CSP закрывает всё, что не разрешено явно; скрипты только свои`, () => {
    const policy = csp(page);
    assert.deepEqual(policy['default-src'], ["'none'"]);
    for (const directive of ['base-uri', 'form-action', 'object-src']) assert.deepEqual(policy[directive], ["'none'"], directive);
    for (const value of policy['script-src']) {
      assert.ok(value === "'self'" || value === 'https://accounts.google.com/gsi/client', `script-src ${value}`);
    }
    for (const values of Object.values(policy)) {
      assert.ok(!values.includes("'unsafe-eval'"), 'без unsafe-eval');
      assert.ok(!values.includes('*') && !values.includes('https:') && !values.includes('http:'), 'без масок');
    }
    assert.ok(!policy['script-src'].includes("'unsafe-inline'"), 'без inline-скриптов');
    assert.deepEqual(policy['worker-src'], ["'self'"], 'worker PDF.js только свой');
    assert.match(html(page), /<meta name="referrer" content="strict-origin">/);
    assert.ok(html(page).indexOf('Content-Security-Policy') < html(page).indexOf('<script'), 'CSP раньше первого скрипта');
  });
}

test('index.html: сеть только к Google Sheets и входу Google; стили и HTML без inline', () => {
  const policy = csp('index.html');
  assert.deepEqual(policy['connect-src'], ["'self'", 'https://sheets.googleapis.com', 'https://www.googleapis.com', 'https://oauth2.googleapis.com', 'https://accounts.google.com/gsi/']);
  assert.deepEqual(policy['frame-src'], ['https://accounts.google.com/gsi/']);
  assert.ok(!policy['style-src'].includes("'unsafe-inline'"));
  const page = html('index.html');
  assert.doesNotMatch(page, /\sstyle="/, 'нет style-атрибутов');
  assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)[^>]*>/, 'нет inline-скриптов');
  assert.doesNotMatch(page, /\son[a-z]+="/i, 'нет обработчиков в разметке');
});

test('index.html: адрес входа Google в CSP совпадает с тем, что грузит js/auth.js', async () => {
  const { GIS_SCRIPT_URL } = await import('../js/auth.js');
  assert.ok(csp('index.html')['script-src'].includes(GIS_SCRIPT_URL));
});
