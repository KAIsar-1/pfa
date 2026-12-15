// QUEUE-20 (W69–W71): запись правил категорий и их работа при импорте. Имитация Google Sheets, без сети и реальных данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSheetsApi, SHEET_SCHEMAS } from '../js/sheets-api.js';
import { commitImport } from '../js/import-commit.js';
import { loadRecentImports as loadImports } from '../js/import-cancel.js';
import { EDIT_REASON, isManualCategory, isRuleCategory } from '../js/change-history.js';
import { invertRules, isPattern, readRules, rememberRule, ruleKey, saveRules, toRule } from '../js/rules.js';
import { editTransactions } from '../js/transaction-edit.js';
import { buildPreviewFromParsed } from '../ui/import-page.js';
import { SPREADSHEET_ID, createFakeSheets, readyGrids } from './fake-sheets.js';

const T0 = '2026-12-01T09:00:00.000Z';
const SHOP = { pattern: 'MAGNUM', type: 'Expense', categoryId: 'food', isOn: true, match: 'Contains' };
const rowOf = (sheet, values) => SHEET_SCHEMAS[sheet].map((key) => values[key] ?? '');
const ruleRow = (RuleID, Pattern, CategoryID, o = {}) => rowOf('Rules', {
  RuleID, MatchType: 'Contains', Field: 'Description', Pattern, Direction: 'Debit', CategoryID, Priority: Pattern.length, Confidence: 1, RequiresReview: false, IsActive: true, CreatedBy: 'User', UpdatedAt: T0, UpdatedBy: 'User', ...o,
});

function setup({ rules = [] } = {}) {
  const grids = readyGrids();
  grids.Rules.push(...rules);
  grids.Categories.push(['food', 'Продукты', '', 'Expense', true], ['cafe', 'Кафе', '', 'Expense', true], ['off', 'Старая', '', 'Expense', false], ['salary', 'Зарплата', '', 'Income', true]);
  const server = createFakeSheets({ titles: Object.keys(grids), grids });
  const sheetsApi = createSheetsApi({ spreadsheetId: SPREADSHEET_ID, getAccessToken: () => 'tok', fetchImpl: server.fetchImpl, sleep: async () => {} });
  const grid = (name) => server.state.sheets.find((sheet) => sheet.title === name).grid;
  const common = { sheetsApi, now: '2026-12-14T10:00:00.000Z', locks: null };
  const read = async (name) => (await sheetsApi.readSheet(name)).rows.map((row) => row.values);
  return {
    server, sheetsApi, grid, read,
    save: (changes, operationId = 'op') => saveRules({ ...common, changes, operationId }),
    remember: (rule, operationId = 'op') => rememberRule({ ...common, rule, operationId }),
    rules: async () => (await read('Rules')).map(toRule),
  };
}

// ---------- запись ----------

test('правило: добавить, изменить, выключить, удалить; каждое действие отменяется и остаётся в истории', async () => {
  const ctx = setup();
  const added = await ctx.save([{ expected: null, next: SHOP }], 'op1');
  const { id } = added.changes[0];
  assert.deepEqual(await ctx.rules(), [{ id, ...SHOP }]);
  const [row] = await ctx.read('Rules');
  assert.deepEqual([row.Field, row.Direction, row.Priority, row.RequiresReview, row.IsActive], ['Description', 'Debit', 6, false, true]);

  const next = { ...SHOP, pattern: 'Magnum Cafe', categoryId: 'cafe' };
  const edited = await ctx.save([{ id, expected: SHOP, next }], 'op2');
  assert.deepEqual(await ctx.rules(), [{ id, ...next }]);
  await ctx.save(invertRules(edited.changes), 'op3');
  assert.deepEqual(await ctx.rules(), [{ id, ...SHOP }]);

  await ctx.save([{ id, expected: SHOP, next: { ...SHOP, isOn: false } }], 'op4');
  assert.equal((await ctx.read('Rules'))[0].IsActive, false);
  const removed = await ctx.save([{ id, expected: { ...SHOP, isOn: false }, next: null }], 'op5');
  assert.deepEqual([removed.rules, await ctx.rules()], [[], []]);
  await ctx.save(invertRules(removed.changes), 'op6');
  assert.deepEqual(await ctx.rules(), [{ id, ...SHOP, isOn: false }]);
  const events = await ctx.read('ChangeLog');
  assert.deepEqual(events.map((event) => [event.EntityType, event.ChangeType]), ['Create', 'Update', 'Update', 'Update', 'Delete', 'Create'].map((type) => ['Rule', type]));
  assert.equal(events[0].NewValue, 'MAGNUM | Expense | food | включено');
});

test('то же правило второй раз не записывается: регистр и знаки не важны; доход и расход — разные правила', async () => {
  const ctx = setup({ rules: [ruleRow('r1', 'MAGNUM', 'food')] });
  await assert.rejects(ctx.save([{ expected: null, next: { ...SHOP, pattern: ' magnum. ' } }]), { code: 'EXISTS' });
  assert.equal(ctx.server.writes().length, 0);
  await ctx.save([{ expected: null, next: { ...SHOP, type: 'Income', categoryId: 'salary' } }]);
  assert.equal((await ctx.rules()).length, 2);
  await assert.rejects(ctx.save([{ id: 'r1', expected: SHOP, next: { ...SHOP, type: 'Income', categoryId: 'salary' } }], 'op2'), { code: 'EXISTS' });
});

test('категория должна быть в таблице, включена и того же вида; короткий текст не принимается', async () => {
  const ctx = setup();
  for (const categoryId of ['нет', 'off', 'salary']) await assert.rejects(ctx.save([{ expected: null, next: { ...SHOP, categoryId } }]), { code: 'CONFLICT' });
  for (const pattern of ['', 'ab', '--- .', 'x'.repeat(301)]) await assert.rejects(ctx.save([{ expected: null, next: { ...SHOP, pattern } }]), { code: 'INVALID_INPUT' });
  assert.equal(ctx.server.writes().length, 0);
  assert.deepEqual([isPattern('a.b-c'), isPattern('abc'), isPattern('№ 12')], [true, true, false]);
});

test('чужая правка правила не затирается', async () => {
  const ctx = setup({ rules: [ruleRow('r1', 'MAGNUM', 'cafe')] });
  await assert.rejects(ctx.save([{ id: 'r1', expected: SHOP, next: null }]), { code: 'CONFLICT' });
  assert.equal(ctx.server.writes().length, 0);
});

test('сбой на каждом шаге: повтор того же действия доводит запись без дублей', async () => {
  for (const op of ['append', 'headers']) {
    const ctx = setup({ rules: [ruleRow('r1', 'SULPAK', 'food')] });
    const changes = [{ id: 'r1', expected: { ...SHOP, pattern: 'SULPAK' }, next: { ...SHOP, pattern: 'SULPAK', categoryId: 'cafe' } }, { expected: null, next: SHOP }];
    ctx.server.fail(op, { status: 400, times: 1 });
    await assert.rejects(ctx.save(changes));
    await ctx.save(changes);
    await ctx.save(changes);
    assert.deepEqual((await ctx.rules()).map((rule) => [rule.pattern, rule.categoryId]), [['SULPAK', 'cafe'], ['MAGNUM', 'food']]);
    assert.equal((await ctx.read('ChangeLog')).length, 2);
  }
});

test('столбцы, которых на экране нет, при правке сохраняются', async () => {
  const ctx = setup({ rules: [ruleRow('r1', 'MAGNUM', 'food', { MatchType: 'StartsWith', SubcategoryID: 'sub', CreatedBy: 'Import' })] });
  await ctx.save([{ id: 'r1', expected: { ...SHOP, match: 'StartsWith' }, next: { ...SHOP, match: 'StartsWith', pattern: 'MAGNUM 5' } }]);
  const [row] = await ctx.read('Rules');
  assert.deepEqual([row.MatchType, row.SubcategoryID, row.CreatedBy, row.Pattern], ['StartsWith', 'sub', 'Import', 'MAGNUM 5']);
});

test('«Создать правило» из операции: новое, обновление прежнего, ничего, если такое уже есть', async () => {
  const ctx = setup();
  const { match, isOn, ...rule } = SHOP;
  assert.equal((await ctx.remember(rule, 'op1')).changes[0].expected, null);
  const writes = ctx.server.writes().length;
  assert.deepEqual((await ctx.remember({ ...rule, pattern: 'magnum' }, 'op2')).changes, []);
  assert.equal(ctx.server.writes().length, writes);
  const updated = await ctx.remember({ ...rule, categoryId: 'cafe' }, 'op3');
  assert.deepEqual([updated.changes[0].expected.categoryId, (await ctx.rules())[0].categoryId], ['food', 'cafe']);
  await ctx.save(invertRules(updated.changes), 'op4');
  assert.equal((await ctx.rules())[0].categoryId, 'food');
});

test('строки с ошибкой не показываются, но сосчитаны; правило «с проверкой» показано выключенным', async () => {
  const ctx = setup({ rules: [ruleRow('r1', 'MAGNUM', 'food', { RequiresReview: true }), ruleRow('', 'A B C', 'food'), ruleRow('r2', '', 'food'), ruleRow('r3', 'SULPAK', ''), ruleRow('r1', 'TWIN', 'food')] });
  const { rules, skipped } = readRules(await ctx.read('Rules'));
  assert.deepEqual([rules.map((rule) => [rule.id, rule.isOn]), skipped], [[['r1', false]], 4]);
  assert.equal(ruleKey(rules[0]), 'magnum|Expense');
});

// ---------- импорт ----------

let number = 0;
const info = { periodStart: '2026-12-01', periodEnd: '2026-12-31', totalDebit: '400,00', totalCredit: '0,00', openingBalance: '1000,00', closingBalance: '600,00' };
const parsed = ['MAGNUM Almaty', 'Magnum Cafe, Abay 1', 'Sulpak', 'Перевод MAGNUM'].map((description, index) => ({
  bank: 'Kaspi', accountId: 'ACC-1', date: `2026-12-0${index + 1}`, time: '10:00:00', amount: '100,00', currency: 'KZT', direction: 'Debit', type: index === 3 ? 'Transfer' : 'Expense', description, sourceTransactionId: null,
}));
const preview = (importId) => buildPreviewFromParsed({ parsed, expected: {}, info, unmapped: [], warnings: [] }, { importId, idFactory: () => `rule-draft-${number += 1}` });
const fileInfo = { name: 'rules.pdf', size: 10, hash: 'c'.repeat(64) };
const commit = (ctx, ready, now = '2026-12-14T10:00:00Z') => commitImport({ sheetsApi: ctx.sheetsApi, preview: ready, fileInfo, now: new Date(now), locks: null });
const categoriesOf = async (ctx) => Object.fromEntries((await ctx.read('Transactions')).map((row) => [row.Description, row.CategoryID ?? '']));
const RULES = [ruleRow('r1', 'MAGNUM', 'food'), ruleRow('r2', 'magnum cafe', 'cafe'), ruleRow('r3', 'Sulpak', 'food', { IsActive: false })];
const EXPECTED = { 'MAGNUM Almaty': 'food', 'Magnum Cafe, Abay 1': 'cafe', Sulpak: '', 'Перевод MAGNUM': 'food' };

test('импорт: сильнее правило с более длинным текстом; выключенное не действует; перевод по правилу расхода становится расходом', async () => {
  const ctx = setup({ rules: RULES });
  const result = await commit(ctx, await preview('IMP'));
  assert.deepEqual([result.importedCount, result.categorizedCount, result.ruleWarning], [4, 3, null]);
  assert.deepEqual(await categoriesOf(ctx), EXPECTED);
  const events = await ctx.read('ChangeLog');
  const byRule = events.filter((event) => event.Reason === EDIT_REASON.RULE);
  assert.deepEqual(byRule.map((event) => [event.NewValue, event.RelatedEntityID, event.ChangedBy]), [['food', 'r1', 'Rule'], ['cafe', 'r2', 'Rule'], ['Expense', 'r1', 'Rule'], ['food', 'r1', 'Rule']]);
  assert.equal((await ctx.read('Transactions'))[3].Type, 'Expense');
  const [row] = await ctx.read('Transactions');
  assert.deepEqual([isRuleCategory(row, events), isManualCategory(row, events)], [true, false]);
});

test('без правил импорт прежний: читается только лист Rules, лишних событий нет', async () => {
  const ctx = setup();
  const result = await commit(ctx, await preview('IMP'));
  assert.equal(result.categorizedCount, 0);
  assert.equal((await ctx.read('ChangeLog')).length, 4);
});

test('категория от правила не считается правкой пользователя при отмене импорта, своя — считается', async () => {
  const ctx = setup({ rules: RULES });
  await commit(ctx, await preview('IMP'));
  assert.equal((await loadImports(ctx.sheetsApi))[0].editedCount, 0);
  const [row] = await ctx.read('Transactions');
  await editTransactions({ sheetsApi: ctx.sheetsApi, items: [{ transactionId: row.TransactionID, expectedUpdatedAt: row.UpdatedAt, changes: { CategoryID: 'cafe' } }], reason: EDIT_REASON.MANUAL, operationId: 'e', now: '2026-12-14T11:00:00.000Z', locks: null });
  assert.equal((await loadImports(ctx.sheetsApi))[0].editedCount, 1);
});

test('сбой после записи операций: повтор с новой страницы дописывает историю и не трогает категории, даже если правило уже другое', async () => {
  const ctx = setup({ rules: RULES });
  const { appendRowsBatch } = ctx.sheetsApi;
  const broken = { ...ctx.sheetsApi, appendRowsBatch: (name, rows) => (name === 'ChangeLog' ? Promise.reject(Object.assign(new Error('сбой'), { code: 'NETWORK' })) : appendRowsBatch(name, rows)) };
  await assert.rejects(commitImport({ sheetsApi: broken, preview: await preview('IMP-A'), fileInfo, now: new Date('2026-12-14T10:00:00Z'), locks: null }));
  assert.deepEqual(await categoriesOf(ctx), EXPECTED);
  await ctx.save([{ id: 'r1', expected: SHOP, next: { ...SHOP, categoryId: 'cafe' } }]);
  const result = await commit(ctx, await preview('IMP-B'), '2026-12-14T12:00:00Z');
  assert.equal(result.importedCount, 4);
  assert.deepEqual(await categoriesOf(ctx), EXPECTED);
  const events = (await ctx.read('ChangeLog')).filter((event) => event.Reason === EDIT_REASON.RULE);
  assert.deepEqual(events.map((event) => event.NewValue), ['food', 'cafe', 'Expense', 'food']);
});

test('ошибка в листе Rules импорт не останавливает, но попадает в итог', async () => {
  const ctx = setup({ rules: [ruleRow('r1', 'MAGNUM', 'food', { IsActive: 'может быть' })] });
  const result = await commit(ctx, await preview('IMP'));
  assert.deepEqual([result.importedCount, result.importStatus], [4, 'CompletedWithWarnings']);
  assert.equal(result.ruleWarning, 'Правила категорий не применены: в таблице ошибка (лист Rules, строка 2).');
  assert.match((await ctx.read('ImportLog'))[0].Warnings, /Правила категорий не применены/);
});

test('сбой связи при чтении правил: ничего не записано, импорт можно повторить', async () => {
  const ctx = setup({ rules: RULES });
  const { readSheet } = ctx.sheetsApi;
  let isBroken = true;
  const flaky = { ...ctx.sheetsApi, readSheet: (name) => (name === 'Rules' && isBroken ? Promise.reject(Object.assign(new Error('сеть'), { code: 'NETWORK_ERROR' })) : readSheet(name)) };
  const ready = await preview('IMP');
  const run = () => commitImport({ sheetsApi: flaky, preview: ready, fileInfo, now: new Date('2026-12-14T10:00:00Z'), locks: null });
  await assert.rejects(run());
  assert.equal((await ctx.read('Transactions')).length, 0);
  isBroken = false;
  assert.equal((await run()).categorizedCount, 3);
});

test('правило «не доход и не расход»: перевод не попадает в проверку, покупка становится переводом; это не правка пользователя', async () => {
  const ctx = setup({ rules: [ruleRow('t1', 'Перевод MAGNUM', 'TRANSFER', { Direction: '' }), ruleRow('t2', 'Sulpak', 'TRANSFER', { Direction: '' }), ruleRow('r1', 'MAGNUM', 'food')] });
  const result = await commit(ctx, await preview('IMP'));
  assert.equal(result.importedCount, 4);
  const rows = Object.fromEntries((await ctx.read('Transactions')).map((row) => [row.Description, [row.Type, row.CategoryID ?? '', row.RelationshipStatus ?? '']]));
  assert.deepEqual(rows, {
    'MAGNUM Almaty': ['Expense', 'food', ''], 'Magnum Cafe, Abay 1': ['Expense', 'food', ''],
    Sulpak: ['Transfer', '', 'Reviewed'], 'Перевод MAGNUM': ['Transfer', '', 'Reviewed'],
  });
  const events = (await ctx.read('ChangeLog')).filter((event) => event.Reason === EDIT_REASON.RULE);
  assert.deepEqual(events.filter((event) => event.Field !== 'CategoryID').map((event) => [event.Field, event.OldValue ?? '', event.NewValue, event.RelatedEntityID]),
    [['Type', 'Expense', 'Transfer', 't2'], ['RelationshipStatus', '', 'Reviewed', 't2'], ['RelationshipStatus', '', 'Reviewed', 't1']]);
  assert.equal((await loadImports(ctx.sheetsApi))[0].editedCount, 0);
});

test('правило «не доход и не расход» записывается без категории и направления', async () => {
  const ctx = setup();
  await ctx.save([{ expected: null, next: { pattern: 'Перевод другу', type: 'Transfer', categoryId: 'TRANSFER', isOn: true } }]);
  const [row] = await ctx.read('Rules');
  assert.deepEqual([row.CategoryID, row.Direction ?? '', toRule(row).type], ['TRANSFER', '', 'Transfer']);
  await assert.rejects(ctx.save([{ expected: null, next: { pattern: 'Ещё перевод', type: 'Transfer', categoryId: 'food', isOn: true } }]), /Не выбрана категория/);
});
