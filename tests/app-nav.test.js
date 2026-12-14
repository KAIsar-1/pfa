// Разметка меню и шапки по согласованному макету v3 (public/ui-mockups-v3.html):
// иконки, подписи, aria-связи, закрытые пункты.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../ui/app.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';

const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

function fakeAuth() {
  let state = { status: 'signed_out', expiresAt: null, scope: 'scope' };
  const listeners = new Set();
  return {
    getState: () => state,
    getAccessToken: () => (state.status === 'signed_in' ? 'tok' : null),
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn: () => Promise.resolve(state),
    signOut: () => Promise.resolve({ revoked: true }),
    set(status, expiresAt = null) { state = { ...state, status, expiresAt }; for (const l of [...listeners]) l(state); },
  };
}

async function start({ ready, hash = '#operations', theme, expiresAt }) {
  const auth = fakeAuth();
  const api = { async inspectSpreadsheet() { return ready ? { status: 'READY', sheets: [] } : { status: 'EMPTY', defaultSheet: 'Лист1', sheets: [{ title: 'Лист1' }], populated: {} }; } };
  const link = { getApi: () => api, loadTransactions: async () => ({ rows: [] }) };
  const root = new FakeEl('div');
  const stub = () => ({ reload() {}, destroy() {} });
  const app = startApp({ root, auth, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, link, windowRef: { location: { hash } }, sections: { mountImport: stub, mountOperations: stub }, ...(theme ? { theme } : {}) });
  auth.set('signed_in', expiresAt);
  await settle();
  const nav = root.find((n) => n.tagName === 'nav');
  return { app, nav, root, items: nav.find((n) => n.tagName === 'ul').children };
}
const byClass = (root, name) => root.find((n) => hasClass(n, name));
const gearOf = (root) => root.find((n) => hasClass(n, 'round') && !hasClass(n, 'review-link'));
const icon = (li) => li.find((n) => n.tagName === 'svg');

test('меню: один список с подписью «Разделы PFA», у каждого пункта иконка и подпись', async () => {
  const { app, nav, items } = await start({ ready: true });
  assert.equal(nav.attrs['aria-label'], 'Разделы PFA');
  assert.equal(nav.find((n) => n.tagName === 'ul').attrs.role, 'list');
  assert.equal(items.length, 4);
  for (const item of items) {
    assert.equal(icon(item).attrs['aria-hidden'], 'true');
    assert.ok(byClass(item, 'nav-lbl').textContent);
  }
  assert.doesNotMatch(textOf(nav), /Импорт|Настройки|V1\.0/, 'импорт и настройки — в шапке');
  app.stop();
});

test('текущий раздел отмечен aria-current один раз; неготовый экран — не ссылка, с подсказкой', async () => {
  const { app, root, items } = await start({ ready: true });
  const current = items[1].find((n) => n.tagName === 'a');
  assert.deepEqual([current.attrs.href, current.attrs['aria-current'], current.attrs['aria-disabled']], ['#operations', 'page', undefined]);
  assert.equal(byClass(root, 'hdr-import').attrs['aria-current'], undefined);
  assert.equal(gearOf(root).attrs['aria-current'], undefined);
  const soon = byClass(items[3], 'nav-soon');
  assert.equal(soon.tagName, 'span');
  assert.equal(soon.attrs.title, 'Раздел появится в следующих обновлениях');
  app.stop();
});

test('таблица не готова: «Операции» и «Загрузить выписку» без href, с aria-disabled и подсказкой', async () => {
  const { app, root, items } = await start({ ready: false });
  for (const link of [items[1].find((n) => n.tagName === 'a'), byClass(root, 'hdr-import')]) {
    assert.equal(link.attrs.href, undefined);
    assert.equal(link.attrs['aria-disabled'], 'true');
    assert.equal(link.attrs.title, 'Станет доступно, когда таблица подготовлена');
  }
  assert.equal(gearOf(root).attrs.href, '#settings', 'настройки открыты всегда');
  app.stop();
});

test('настройки: срок входа — «до ЧЧ:ММ» по местному времени; тема переключается и применяется при запуске', async () => {
  const calls = [];
  const theme = { get: () => 'dark', set: (value) => calls.push(value), apply: () => calls.push('apply') };
  const { app, root } = await start({ ready: true, hash: '#settings', theme, expiresAt: new Date(2026, 11, 14, 9, 5).getTime() });
  assert.match(textOf(root), /Вход на этом устройстве до 09:05/);
  const group = byClass(root, 'seg');
  assert.deepEqual([group.attrs.role, group.attrs['aria-label']], ['radiogroup', 'Тема']);
  const inputs = group.children.map((label) => label.find((n) => n.tagName === 'input'));
  assert.deepEqual(inputs.map((i) => [i.type, i.name, i.value, i.checked]), [['radio', 'pfa-theme', 'system', false], ['radio', 'pfa-theme', 'light', false], ['radio', 'pfa-theme', 'dark', true]]);
  inputs[1].checked = true;
  for (const fn of inputs[1].listeners.change) fn();
  assert.deepEqual(calls, ['apply', 'light']);
  app.stop();
});
