// W27: ID таблицы хранится на устройстве (localStorage), а не в коде сайта.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STORAGE_KEY, clearStoredSpreadsheetId, parseSpreadsheetInput, readStoredSpreadsheetId, storeSpreadsheetId, resolveSpreadsheetId, resolveConfig, missingSiteConfig, isPlaceholder,
} from '../js/spreadsheet-setting.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); }, removeItem: (k) => data.delete(k) };
}

test('ссылка на таблицу или сам ID -> ID', () => {
  for (const input of [
    ID, `  ${ID}  `,
    `https://docs.google.com/spreadsheets/d/${ID}`,
    `https://docs.google.com/spreadsheets/d/${ID}/edit`,
    `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=0`,
    `https://docs.google.com/spreadsheets/d/${ID}/edit?usp=sharing`,
    `https://docs.google.com/spreadsheets/u/1/d/${ID}/edit`,
    `docs.google.com/spreadsheets/d/${ID}/edit`,
    `HTTPS://DOCS.GOOGLE.COM/spreadsheets/d/${ID}/edit`,
    `https://docs.google.com/a/example.kz/spreadsheets/d/${ID}/edit`,
  ]) assert.equal(parseSpreadsheetInput(input), ID, input);
});

test('не таблица -> null', () => {
  for (const input of [
    '', '   ', null, undefined, 42, 'abc', 'REPLACE_WITH_SPREADSHEET_ID'.slice(0, 20),
    `http://docs.google.com/spreadsheets/d/${ID}/edit`, // не https
    `https://docs.google.com.evil.example/spreadsheets/d/${ID}`,
    `https://example.com/spreadsheets/d/${ID}`,
    `https://docs.google.com/document/d/${ID}/edit`,
    `${ID}<script>`, `${ID} ${ID}`, 'x'.repeat(200),
  ]) assert.equal(parseSpreadsheetInput(input), null, String(input));
});

test('сохранение и чтение на устройстве; испорченное значение не используется', () => {
  const storage = memoryStorage();
  assert.equal(readStoredSpreadsheetId(storage), null);
  assert.equal(storeSpreadsheetId(ID, storage), true);
  assert.equal(storage.data.get(STORAGE_KEY), ID);
  assert.equal(readStoredSpreadsheetId(storage), ID);
  assert.throws(() => storeSpreadsheetId('https://docs.google.com/spreadsheets/d/' + ID, storage), TypeError, 'хранится только ID');
  assert.equal(readStoredSpreadsheetId(memoryStorage({ [STORAGE_KEY]: 'не ID' })), null);
  assert.equal(readStoredSpreadsheetId(memoryStorage({ [STORAGE_KEY]: ` ${ID}` })), null);
});

test('«Забыть»: ID убирается с устройства', () => {
  const storage = memoryStorage({ [STORAGE_KEY]: ID, other: 'x' });
  assert.equal(clearStoredSpreadsheetId(storage), true);
  assert.equal(readStoredSpreadsheetId(storage), null);
  assert.equal(storage.data.get('other'), 'x', 'чужие ключи не трогаются');
  assert.equal(clearStoredSpreadsheetId({ removeItem() { throw new Error('denied'); } }), false);
  assert.equal(clearStoredSpreadsheetId(null), false);
});

test('хранилище недоступно или бросает — без исключений наружу', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.equal(readStoredSpreadsheetId(broken), null);
  assert.equal(storeSpreadsheetId(ID, broken), false);
  assert.equal(readStoredSpreadsheetId(null), null);
  assert.equal(storeSpreadsheetId(ID, null), false);
  const silent = { getItem: () => null, setItem() {} }; // «сохранил», но не сохранил
  assert.equal(storeSpreadsheetId(ID, silent), false);
});

test('какой ID берётся: устройство важнее config.js; заглушка и пустое значение не используются', () => {
  const OTHER = 'Zz9876543210ZyXwVuTsRqPoNmLkJiHgFeDcBa-_0000';
  assert.equal(resolveSpreadsheetId({ storage: memoryStorage({ [STORAGE_KEY]: ID }), config: { SPREADSHEET_ID: OTHER } }), ID);
  assert.equal(resolveSpreadsheetId({ storage: memoryStorage(), config: { SPREADSHEET_ID: OTHER } }), OTHER);
  assert.equal(resolveSpreadsheetId({ storage: memoryStorage(), config: { SPREADSHEET_ID: 'REPLACE_WITH_SPREADSHEET_ID' } }), '');
  assert.equal(resolveSpreadsheetId({ storage: null, config: { SPREADSHEET_ID: '' } }), '');
  const config = resolveConfig({ storage: memoryStorage({ [STORAGE_KEY]: ID }), config: { CLIENT_ID: 'c', SPREADSHEET_ID: 'REPLACE_WITH_SPREADSHEET_ID', PAGES_URL: 'p' } });
  assert.deepEqual({ ...config }, { CLIENT_ID: 'c', SPREADSHEET_ID: ID, PAGES_URL: 'p' });
  assert.ok(Object.isFrozen(config));
});

test('для входа нужны только CLIENT_ID и PAGES_URL; заглушки считаются незаполненными', () => {
  assert.deepEqual(missingSiteConfig({ CLIENT_ID: 'c.apps.googleusercontent.com', PAGES_URL: 'https://u.github.io', SPREADSHEET_ID: '' }), []);
  assert.deepEqual(missingSiteConfig({ CLIENT_ID: 'REPLACE_WITH_CLIENT_ID.apps.googleusercontent.com', PAGES_URL: 'http://localhost:8000' }), ['CLIENT_ID']);
  assert.deepEqual(missingSiteConfig({}), ['CLIENT_ID', 'PAGES_URL']);
  assert.equal(isPlaceholder('  REPLACE_WITH_X'), true);
  assert.equal(isPlaceholder(ID), false);
});
