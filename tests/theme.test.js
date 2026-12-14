// js/theme.js: выбор темы хранится в браузере и ставится атрибутом data-theme.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { THEME_KEY, createThemeSetting } from '../js/theme.js';
import { FakeEl } from './fake-dom.js';

function memory(initial = {}) {
  const data = { ...initial };
  return { data, getItem: (k) => data[k] ?? null, setItem(k, v) { data[k] = v; }, removeItem(k) { delete data[k]; } };
}

test('по умолчанию — тема системы, атрибута нет; выбор сохраняется; «как в системе» стирает запись', () => {
  const storage = memory();
  const target = new FakeEl('html');
  const theme = createThemeSetting({ storage, target });
  theme.apply();
  assert.deepEqual([theme.get(), target.getAttribute('data-theme')], ['system', null]);
  theme.set('dark');
  assert.deepEqual([theme.get(), target.getAttribute('data-theme'), storage.data[THEME_KEY]], ['dark', 'dark', 'dark']);
  assert.equal(createThemeSetting({ storage, target }).get(), 'dark');
  theme.set('system');
  assert.deepEqual([target.getAttribute('data-theme'), THEME_KEY in storage.data], [null, false]);
  assert.throws(() => theme.set('blue'), RangeError);
});

test('чужое значение и недоступное хранилище — тема системы, без ошибок', () => {
  assert.equal(createThemeSetting({ storage: memory({ [THEME_KEY]: 'x"y' }), target: null }).get(), 'system');
  const broken = { getItem() { throw new Error('нет'); }, setItem() { throw new Error('нет'); }, removeItem() { throw new Error('нет'); } };
  const target = new FakeEl('html');
  const theme = createThemeSetting({ storage: broken, target });
  theme.set('light');
  assert.deepEqual([theme.get(), target.getAttribute('data-theme')], ['light', 'light']);
});

test('js/theme-boot.js читает тот же ключ и ставит только известную тему', () => {
  const source = fs.readFileSync(new URL('../js/theme-boot.js', import.meta.url), 'utf8');
  for (const [saved, expected] of [['dark', 'dark'], ['light', 'light'], ['system', null], ['x', null], [null, null]]) {
    const target = new FakeEl('html');
    vm.runInNewContext(source, { localStorage: memory(saved ? { [THEME_KEY]: saved } : {}), document: { documentElement: target } });
    assert.equal(target.getAttribute('data-theme'), expected);
  }
  assert.doesNotThrow(() => vm.runInNewContext(source, { document: {} }), 'без хранилища');
});
