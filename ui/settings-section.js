/**
 * QUEUE-20 (W70, W72): карточки «Настроек», которым нужна таблица, — «Правила категорий» и «Скачать данные».
 *
 * mountSettingsSection({ rulesRoot, exportRoot, documentRef, loadTransactions, editor, saveFile }) -> { reload, destroy }
 * Каждая карточка загружается сама по себе: ошибка в листе Rules не мешает скачать операции.
 */
import { createDialogs } from './dialogs.js';
import { mountExportCard } from './export-card.js';
import { createOperationEditor } from './operation-editor.js';
import { accountLabels, toItem } from './operations-model.js';
import { mountRulesCard } from './rules-card.js';

export function mountSettingsSection({ rulesRoot, exportRoot, documentRef = document, windowRef = documentRef?.defaultView ?? null, loadTransactions, editor, saveFile, openFile = null } = {}) {
  if (typeof rulesRoot?.replaceChildren !== 'function' || typeof exportRoot?.replaceChildren !== 'function') throw new TypeError('rulesRoot и exportRoot обязательны.');
  if (typeof loadTransactions !== 'function' || !editor) throw new TypeError('loadTransactions и editor обязательны.');
  const host = documentRef.createElement('div');
  const dialogs = createDialogs({ host, documentRef, windowRef });
  const { make, button } = dialogs;
  let destroyed = false;
  let generation = 0;
  let items = [];
  let lists = null; // { categories, accounts }

  const edit = createOperationEditor({
    dialogs, editor, focusItem: () => {}, onStale: () => { reload(); },
    state: () => ({ items, labels: accountLabels(items, lists?.accounts), categories: lists?.categories ?? [], accounts: lists?.accounts ?? [], events: [], imports: [] }),
    onApplied: (result) => {
      if (result.categories && lists) lists.categories = result.categories;
      if (!destroyed && result.rules) rulesCard.setRows(result.rules);
    },
    onCategories(rows) { if (lists) lists.categories = rows; if (!destroyed) rulesCard.render(); },
  });

  /** Карточка с местом под состояние: «Загрузка…», ошибка или содержимое. */
  function frame(root, title, note) {
    const card = make('section', 'card');
    const head = make('div', 'section-head');
    const actions = make('div');
    head.append(make('h2', null, title), actions);
    const status = make('div', 'slot');
    const content = make('div');
    const show = (isReady, ...nodes) => { status.replaceChildren(...nodes); content.hidden = !isReady; actions.hidden = !isReady; };
    card.append(head, ...(note ? [make('p', 'muted', note)] : []), status, content);
    root.replaceChildren(card);
    return {
      actions, content,
      loading() {
        if (!content.hidden) return; // прежнее содержимое остаётся на месте
        const text = make('p', 'muted', 'Загрузка…');
        text.setAttribute('role', 'status');
        show(false, text);
      },
      ready: () => show(true),
      failed(error) {
        // Название листа и номер строки помогают найти ошибку; значений ячеек в этом тексте нет.
        const reason = error?.code === 'INVALID_SHEET_VALUE' ? error.message : 'Проверьте подключение к Google Таблицам и повторите попытку.';
        const box = make('div', 'st err');
        box.setAttribute('role', 'alert');
        const row = make('div', 'btns');
        row.append(button('secondary', 'Повторить', () => { reload(); }));
        box.append(make('h3', null, 'Не удалось загрузить'), make('p', null, reason), row);
        show(false, box);
      },
    };
  }
  const rulesFrame = frame(rulesRoot, 'Правила категорий', 'Срабатывают при загрузке новых выписок. Уже записанные операции не меняют.');
  const exportFrame = frame(exportRoot, 'Скачать данные');
  rulesRoot.append(host);
  const rulesCard = mountRulesCard({ card: rulesFrame.content, actions: rulesFrame.actions, dialogs, edit, editor, state: () => ({ categories: lists?.categories ?? [] }), openFile });
  const exportCard = mountExportCard({ card: exportFrame.content, dialogs, documentRef, ...(saveFile ? { saveFile } : {}) });
  for (const part of [rulesFrame, exportFrame]) { part.content.hidden = true; part.loading(); }

  async function reload() {
    if (destroyed) return;
    generation += 1;
    const id = generation;
    const shared = editor.loadLists();
    const part = async (target, load, show) => {
      target.loading();
      try {
        const [own, common] = await Promise.all([load(), shared]);
        if (destroyed || id !== generation) return;
        lists = common;
        show(own);
        target.ready();
      } catch (error) {
        if (!destroyed && id === generation) target.failed(error);
      }
    };
    await Promise.all([
      part(rulesFrame, () => editor.loadRules(), (rows) => rulesCard.setRows(rows)),
      part(exportFrame, () => loadTransactions(), (sheet) => { items = sheet.rows.map(toItem); exportCard.setData({ items, ...lists }); }),
    ]);
  }
  reload();

  return Object.freeze({
    reload,
    destroy() {
      destroyed = true;
      dialogs.destroy();
      rulesRoot.replaceChildren();
      exportRoot.replaceChildren();
    },
  });
}
