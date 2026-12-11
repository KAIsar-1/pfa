// Разметка навигации К1 относительно принятого макета пары А (pfa-pair-a-light-r1.html):
// подписи, заголовок группы, aria-связи, иконки, закрытые пункты. Состав — по заданию: три раздела.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from '../ui/app.js';
import { FakeEl, fakeDocument, hasClass, textOf, tick } from './fake-dom.js';

const settle = async () => { for (let i = 0; i < 40; i += 1) await tick(); };

// Пути иконок из макета (<nav> в pfa-pair-a-light-r1.html и -dark-r1.html: разметка одинакова).
const MOCKUP_ICON = {
  Импорт: 'M6 3h8l4 4v14H6zM14 3v4h4M12 17v-6M9.5 13l2.5-2.5 2.5 2.5',
  Операции: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
};

function fakeAuth() {
  let state = { status: 'signed_out', expiresAt: null, scope: 'scope' };
  const listeners = new Set();
  return {
    getState: () => state,
    getAccessToken: () => (state.status === 'signed_in' ? 'tok' : null),
    subscribe(l) { listeners.add(l); return () => listeners.delete(l); },
    signIn: () => Promise.resolve(state),
    signOut: () => Promise.resolve({ revoked: true }),
    set(status) { state = { ...state, status }; for (const l of [...listeners]) l(state); },
  };
}

async function start({ ready }) {
  const auth = fakeAuth();
  const api = { async inspectSpreadsheet() { return ready ? { status: 'READY', sheets: [] } : { status: 'EMPTY', defaultSheet: 'Лист1', sheets: [{ title: 'Лист1' }], populated: {} }; } };
  const link = { getApi: () => api, loadTransactions: async () => ({ rows: [] }) };
  const root = new FakeEl('div');
  const stub = () => ({ reload() {}, destroy() {} });
  const app = startApp({ root, auth, documentRef: fakeDocument(), watchOptions: { setTimeoutFn: null }, link, windowRef: { location: { hash: '#connection' } }, sections: { mountImport: stub, mountOperations: stub } });
  auth.set('signed_in');
  await settle();
  const nav = root.find((n) => n.tagName === 'nav');
  return { app, nav, root, items: nav.find((n) => n.tagName === 'ul').children };
}
const icon = (li) => li.find((n) => n.tagName === 'svg');
const pathOf = (li) => icon(li).find((n) => n.tagName === 'path')?.attrs.d;

test('навигация: одна группа с заголовком из макета «ТЕКУЩАЯ ВЕРСИЯ · V1.0», список связан с заголовком (aria-labelledby)', async () => {
  const { app, nav } = await start({ ready: true });
  assert.equal(nav.attrs['aria-label'], 'Разделы PFA');
  const groups = nav.children.filter((n) => hasClass(n, 'nav-group'));
  assert.equal(groups.length, 1, 'группа «В СЛЕДУЮЩИХ ВЕРСИЯХ» не нужна: в навигации только три раздела');
  const title = groups[0].find((n) => hasClass(n, 'nav-title'));
  assert.equal(title.textContent, 'ТЕКУЩАЯ ВЕРСИЯ · V1.0');
  const list = groups[0].find((n) => n.tagName === 'ul');
  assert.equal(list.attrs.role, 'list');
  assert.equal(list.attrs['aria-labelledby'], title.attrs.id);
  assert.equal(title.attrs.id, 'nav-now');
  assert.equal(nav.find((n) => hasClass(n, 'pill')), null, 'плашек «v1.1+» нет');
  assert.doesNotMatch(textOf(nav), /v1\.1|Главная|Банки|Аналитика|следующих версиях/);
  app.stop();
});

test('доступный пункт размечен как «Импорт» в макете: a.nav-import[href][aria-current][title] с иконкой и подписью', async () => {
  const { app, items, root } = await start({ ready: true });
  root.find((n) => n.tagName === 'a' && n.attrs.href === '#connection'); // текущий — «Подключение»
  const current = items[0].find((n) => n.tagName === 'a');
  assert.ok(hasClass(current, 'nav-import'));
  assert.deepEqual([current.attrs.href, current.attrs['aria-current'], current.attrs.title], ['#connection', 'page', 'Настройки']);
  assert.ok(hasClass(icon(items[0]), 'ico') || icon(items[0]).attrs.class?.includes('ico'));
  assert.equal(icon(items[0]).attrs['aria-hidden'], 'true');
  assert.equal(items[0].find((n) => hasClass(n, 'nav-lbl')).textContent, 'Настройки');
  // остальные доступные пункты — ссылки без aria-current и без акцентной заливки
  for (const [index, label, href] of [[1, 'Импорт', '#import'], [2, 'Операции', '#operations']]) {
    const link = items[index].find((n) => n.tagName === 'a');
    assert.ok(hasClass(link, 'nav-link') && !hasClass(link, 'nav-import'));
    assert.deepEqual([link.attrs.href, link.attrs.title, link.attrs['aria-current']], [href, label, undefined]);
  }
  app.stop();
});

test('иконки навигации — из макета: «Импорт» и «Операции» совпадают по пути с pfa-pair-a-*-r1.html', async () => {
  for (const ready of [true, false]) {
    const { app, items } = await start({ ready });
    assert.equal(pathOf(items[1]), MOCKUP_ICON.Импорт, `Импорт (таблица ${ready ? 'готова' : 'не готова'})`);
    assert.equal(pathOf(items[2]), MOCKUP_ICON.Операции, `Операции (таблица ${ready ? 'готова' : 'не готова'})`);
    app.stop();
  }
});

test('закрытый пункт размечен как «будущий» пункт макета: li с title, иконка, подпись и скрытая пометка, без ссылки и плашки', async () => {
  const { app, items } = await start({ ready: false });
  assert.ok(items[0].find((n) => n.tagName === 'a'), '«Подключение» всегда открыто');
  for (const [index, label] of [[1, 'Импорт'], [2, 'Операции']]) {
    const li = items[index];
    assert.ok(hasClass(li, 'nav-off'));
    assert.equal(li.find((n) => n.tagName === 'a'), null);
    assert.equal(li.attrs['aria-disabled'], 'true');
    assert.equal(li.attrs.title, `${label} · Станет доступно, когда таблица подготовлена`);
    assert.ok(icon(li));
    const lbl = li.find((n) => hasClass(n, 'nav-lbl'));
    assert.ok(textOf(lbl).startsWith(label), 'подпись пункта');
    assert.match(textOf(lbl.find((n) => hasClass(n, 'sr-only'))), /^ — станет доступно, когда таблица подготовлена$/);
    assert.equal(li.find((n) => hasClass(n, 'pill')), null);
  }
  app.stop();
});
