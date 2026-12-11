// QUEUE-13 (W31): блок «Последние импорты» и кнопка «Отменить импорт».
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeEl, fakeDocument, textOf, hasClass, tick } from './fake-dom.js';
import { mountRecentImports, RECENT_TEXT } from '../ui/recent-imports.js';

const findAll = (node, predicate, acc = []) => {
  for (const child of node.children) {
    if (predicate(child)) acc.push(child);
    findAll(child, predicate, acc);
  }
  return acc;
};
const byClass = (node, name) => findAll(node, (n) => hasClass(n, name));
const buttonsOf = (node) => findAll(node, (n) => n.tagName === 'button');
const buttonNamed = (node, text) => buttonsOf(node).find((b) => b.textContent === text);

const item = (overrides = {}) => ({
  importId: 'IMP-A', filename: 'kaspi-nov.pdf', importDate: '2026-12-01T09:00:00.000Z', periodStart: '2026-11-01', periodEnd: '2026-11-30',
  status: 'Completed', operationCount: 12, archivedCount: 0, cancelPending: false, canCancel: true, block: null, ...overrides,
});

function mount({ items = [item()], cancelImport = async () => ({}), loadRecentImports } = {}) {
  const root = new FakeEl('div');
  const calls = [];
  let current = items;
  const view = mountRecentImports({
    root, documentRef: fakeDocument(),
    loadRecentImports: loadRecentImports ?? (async () => current),
    cancelImport: async (args) => { calls.push(args); return cancelImport(args); },
  });
  return { root, view, calls, setItems: (next) => { current = next; } };
}

test('W31: без импортов блок скрыт; с импортом — имя файла, период, дата, число операций, статус', async () => {
  const empty = mount({ items: [] });
  await tick();
  assert.equal(empty.root.children[0].hidden, true);
  const { root } = mount();
  await tick();
  assert.equal(root.children[0].hidden, false);
  const text = textOf(root);
  assert.match(text, /Последние импорты/);
  assert.match(text, /kaspi-nov\.pdf/);
  assert.match(text, /Период: 01\.11\.2026 — 30\.11\.2026/);
  assert.match(text, /Загружен: 01\.12\.2026/);
  assert.match(text, /Операций: 12/);
  assert.match(text, /Завершён/);
  assert.ok(buttonNamed(root, RECENT_TEXT.cancel));
});

test('W31: отмена только после подтверждения; «Не отменять» ничего не делает', async () => {
  const { root, calls } = mount();
  await tick();
  buttonNamed(root, RECENT_TEXT.cancel).click();
  assert.match(textOf(root), /Операций будет исключено: 12\. Строки в таблице не удаляются\./);
  assert.equal(calls.length, 0);
  buttonNamed(root, RECENT_TEXT.confirmNo).click();
  assert.equal(calls.length, 0);
  assert.ok(buttonNamed(root, RECENT_TEXT.cancel));
  assert.equal(buttonNamed(root, RECENT_TEXT.confirmYes), undefined);
});

test('W31: подтверждённая отмена вызывает cancelImport один раз и перезагружает список', async () => {
  const state = mount();
  await tick();
  buttonNamed(state.root, RECENT_TEXT.cancel).click();
  state.setItems([item({ status: 'Cancelled', operationCount: 0, archivedCount: 12, canCancel: false })]);
  const yes = buttonNamed(state.root, RECENT_TEXT.confirmYes);
  yes.click();
  yes.click();
  await tick(); await tick();
  assert.deepEqual(state.calls, [{ importId: 'IMP-A' }]);
  const text = textOf(state.root);
  assert.match(text, /Отменён/);
  assert.match(text, /Исключено операций: 12/);
  assert.equal(buttonNamed(state.root, RECENT_TEXT.cancel), undefined);
});

test('W31: ошибка отмены — текст модуля и код, кнопка снова доступна', async () => {
  const error = Object.assign(new Error('В другой вкладке сейчас идёт запись. Дождитесь её завершения и повторите.'), { name: 'ImportCancelError', code: 'IN_PROGRESS', reason: 'IN_PROGRESS' });
  const { root } = mount({ cancelImport: async () => { throw error; } });
  await tick();
  buttonNamed(root, RECENT_TEXT.cancel).click();
  buttonNamed(root, RECENT_TEXT.confirmYes).click();
  await tick(); await tick();
  assert.match(textOf(root), /В другой вкладке сейчас идёт запись\..*\(код: IN_PROGRESS\)/);
  assert.equal(buttonNamed(root, RECENT_TEXT.cancel).disabled, false);
  assert.ok(byClass(root, 'err').length > 0);
});

test('W31: чужая ошибка показывается фиксированным текстом, без внутренних деталей', async () => {
  const { root } = mount({ cancelImport: async () => { throw new Error('внутренние-детали-123'); } });
  await tick();
  buttonNamed(root, RECENT_TEXT.cancel).click();
  buttonNamed(root, RECENT_TEXT.confirmYes).click();
  await tick(); await tick();
  assert.ok(!textOf(root).includes('внутренние-детали-123'));
  assert.match(textOf(root), /Импорт не отменён/);
});

test('W31: запрещённая отмена показывает причину и не даёт кнопки; незавершённая — подсказку', async () => {
  const { root } = mount({ items: [
    item({ importId: 'IMP-B', canCancel: false, block: { code: 'LATER_IMPORT_DEPENDS', message: 'Более поздний импорт (x.pdf, 2026-12-02) не записал операции как дубли операций этого импорта. Сначала отмените его.' } }),
    item({ importId: 'IMP-C', cancelPending: true }),
  ] });
  await tick();
  const [blocked, pending] = byClass(root, 'recent-item');
  assert.match(textOf(blocked), /Сначала отмените его/);
  assert.equal(buttonNamed(blocked, RECENT_TEXT.cancel), undefined);
  assert.match(textOf(pending), /Прошлая отмена не завершилась/);
  assert.ok(buttonNamed(pending, RECENT_TEXT.cancel));
});

test('W31: ошибка загрузки — сообщение и «Повторить»', async () => {
  let fail = true;
  const { root } = mount({ loadRecentImports: async () => { if (fail) throw new Error('x'); return [item()]; } });
  await tick();
  assert.match(textOf(root), /Не удалось загрузить последние импорты/);
  fail = false;
  buttonNamed(root, RECENT_TEXT.retry).click();
  await tick();
  assert.match(textOf(root), /kaspi-nov\.pdf/);
});

// Связка: настоящий клиент Sheets через createSheetsLink и раздел «Импорт» с блоком.
import { createSheetsLink } from '../js/sheets-link.js';
import { SHEET_SCHEMAS } from '../js/sheets-api.js';
import { mountImportSection } from '../ui/import-section.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

function linkWithOneImport() {
  const grids = readyGrids();
  const log = { ImportID: 'IMP-A', Bank: 'Kaspi', AccountID: 'ACC-1', Filename: 'kaspi-nov.pdf', FileHash: 'h', ImportDate: '2026-12-01T09:00:00.000Z',
    ImportStatus: 'Completed', ImportedCount: 1, DuplicateCount: 0, ErrorCount: 0, WarningCount: 0 };
  grids.ImportLog.push(SHEET_SCHEMAS.ImportLog.map((key) => log[key] ?? ''));
  const tx = { TransactionID: 'A1', Date: '2026-11-02', Bank: 'Kaspi', AccountID: 'ACC-1', Description: 'Покупка', NormalizedDescription: 'покупка',
    Amount: 100, Currency: 'KZT', Direction: 'Debit', Type: 'Expense', Fingerprint: 'fp', ImportID: 'IMP-A', Status: 'Confirmed',
    CreatedAt: '2026-12-01T09:00:00.000Z', UpdatedAt: '2026-12-01T09:00:00.000Z', RelationshipStatus: 'NotLinked' };
  grids.Transactions.push(SHEET_SCHEMAS.Transactions.map((key) => tx[key] ?? ''));
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const link = createSheetsLink({ auth: { getAccessToken: () => 'tok' }, config: { SPREADSHEET_ID }, fetchImpl: server.fetchImpl, now: () => new Date('2026-12-10T12:00:00Z') });
  return { server, link };
}

test('W31: связка — список и отмена через createSheetsLink и настоящий клиент', async () => {
  const { server, link } = linkWithOneImport();
  const [entry] = await link.loadRecentImports();
  assert.equal(entry.importId, 'IMP-A');
  assert.equal(entry.operationCount, 1);
  await link.cancelImport({ importId: 'IMP-A' });
  const status = SHEET_SCHEMAS.ImportLog.indexOf('ImportStatus');
  assert.equal(server.state.sheets.find((s) => s.title === 'ImportLog').grid[1][status], 'Cancelled');
  const [after] = await link.loadRecentImports();
  assert.equal(after.status, 'Cancelled');
});

test('W31: раздел «Импорт» показывает блок, только если передан recentImports, и убирает его при destroy', async () => {
  const { link } = linkWithOneImport();
  // import-section пользуется appendChild/removeChild/firstChild; блок — append/replaceChildren.
  class El extends FakeEl {
    get firstChild() { return this.children[0] ?? null; }
    appendChild(child) { this.append(child); return child; }
    removeChild(child) { child.remove(); return child; }
    removeEventListener() {}
  }
  const documentRef = { createElement: (tag) => new El(tag), querySelector: () => null };
  const plain = new El('main');
  mountImportSection({ root: plain, documentRef });
  await tick();
  assert.ok(!textOf(plain).includes('Последние импорты'));
  const root = new El('main');
  const section = mountImportSection({ root, documentRef, recentImports: { load: link.loadRecentImports, cancel: link.cancelImport } });
  for (let i = 0; i < 20 && !textOf(root).includes('kaspi-nov.pdf'); i += 1) await tick();
  assert.match(textOf(root), /Последние импорты/);
  assert.match(textOf(root), /kaspi-nov\.pdf/);
  section.destroy();
  assert.ok(!textOf(root).includes('Последние импорты'));
});
