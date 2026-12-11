import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONFIG, missingConfig } from '../js/config.js';

test('config содержит только публичные поля и не содержит секретов', () => {
  assert.deepEqual(Object.keys(CONFIG).sort(), ['CLIENT_ID', 'PAGES_URL', 'SPREADSHEET_ID']);
  const source = fs.readFileSync(fileURLToPath(new URL('../js/config.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /GOCSPX-/);       // префикс Google Client Secret
  assert.doesNotMatch(source, /\bAIza[\w-]{20,}/); // префикс ключей Google API
});

test('missingConfig перечисляет незаполненные значения', () => {
  assert.deepEqual(missingConfig({ CLIENT_ID: 'x.apps.googleusercontent.com', SPREADSHEET_ID: '', PAGES_URL: ' ' }), ['SPREADSHEET_ID', 'PAGES_URL']);
  assert.deepEqual(missingConfig({ CLIENT_ID: 'a', SPREADSHEET_ID: 'b', PAGES_URL: 'https://u.github.io' }), []);
});
