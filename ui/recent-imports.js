/**
 * QUEUE-13 (W31): блок «Последние импорты» в разделе «Импорт» с кнопкой «Отменить импорт».
 *
 * mountRecentImports({ root, documentRef, loadRecentImports, cancelImport, onCancelled }) -> { reload, destroy }
 *
 * loadRecentImports() -> [{ importId, filename, importDate, periodStart, periodEnd, status, operationCount,
 *   archivedCount, editedCount, cancelPending, canCancel, block }] (js/import-cancel.js); cancelImport({ importId }) отменяет.
 * Пока импортов нет, блок скрыт. Весь текст выводится через textContent.
 */
import { parseDate } from './operations-section.js';

const DASH = '—';

export const RECENT_TEXT = Object.freeze({
  title: 'Последние импорты',
  intro: 'Отмена импорта ничего не удаляет: его операции получают статус Archived и перестают учитываться. Тот же файл потом можно загрузить заново.',
  noName: 'Файл без имени',
  period: 'Период',
  loaded: 'Загружен',
  operations: 'Операций',
  excluded: 'Исключено операций',
  status: Object.freeze({ Completed: 'Завершён', CompletedWithWarnings: 'С предупреждениями', Cancelled: 'Отменён' }),
  cancel: 'Отменить импорт',
  confirmText: (count, edited = 0) => `Отменить этот импорт? Операций будет исключено: ${count}.${edited > 0 ? ` Из них с вашей категорией или комментарием: ${edited}. Если загрузить файл заново, их нужно будет поставить снова.` : ''} Строки в таблице не удаляются.`,
  confirmYes: 'Да, отменить импорт',
  confirmNo: 'Не отменять',
  saving: 'Отменяем импорт…',
  pending: 'Прошлая отмена не завершилась. Нажмите «Отменить импорт», чтобы закончить её.',
  failed: 'Импорт не отменён. Обновите список и повторите.',
  loadError: 'Не удалось загрузить последние импорты.',
  retry: 'Повторить',
});

/** Код ошибки для сообщения: только техническое имя, без значений ячеек. */
function errorCode(error) {
  const code = error?.reason ?? error?.code ?? error?.name;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z_]{2,40}$/.test(code) ? code : null;
}

const dateText = (value) => parseDate(typeof value === 'string' ? value.slice(0, 10) : '')?.text ?? DASH;

export function mountRecentImports({ root, documentRef = document, loadRecentImports, cancelImport, onCancelled, autoload = true } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadRecentImports !== 'function' || typeof cancelImport !== 'function') {
    throw new TypeError('loadRecentImports и cancelImport должны быть функциями.');
  }
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (className, text) => { const node = make('button', className, text); node.type = 'button'; return node; };

  const card = make('section', 'card recent-imports');
  card.setAttribute('aria-label', RECENT_TEXT.title);
  card.hidden = true;
  const head = make('div', 'section-head');
  const titles = make('div');
  titles.append(make('h2', 'recent-title', RECENT_TEXT.title), make('p', 'muted', RECENT_TEXT.intro));
  head.append(titles);
  const list = make('div', 'recent-list');
  card.append(head, list);
  root.replaceChildren(card);

  let generation = 0;
  let destroyed = false;
  // Импорты, отмена которых ещё идёт: после перезагрузки списка их кнопки остаются выключены.
  const inFlight = new Set();

  function buildItem(item) {
    const box = make('div', 'st recent-item');
    box.setAttribute('role', 'group');
    const name = typeof item.filename === 'string' && item.filename.trim() ? item.filename.trim() : RECENT_TEXT.noName;
    const title = make('h3', 'recent-name');
    title.append(make('span', null, name), make('span', `pill${item.status === 'Cancelled' ? '' : item.status === 'CompletedWithWarnings' ? ' warn' : ' good'}`, RECENT_TEXT.status[item.status] ?? item.status));
    box.setAttribute('aria-label', name);
    const count = item.status === 'Cancelled'
      ? `${RECENT_TEXT.excluded}: ${Number(item.archivedCount) || 0}`
      : `${RECENT_TEXT.operations}: ${Number(item.operationCount) || 0}`;
    const meta = make('p', 'muted tiny recent-meta',
      `${RECENT_TEXT.period}: ${dateText(item.periodStart)} — ${dateText(item.periodEnd)} · ${RECENT_TEXT.loaded}: ${dateText(item.importDate)} · ${count}`);
    box.append(title, meta);
    const status = make('p', 'recent-status tiny', '');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const actions = make('div', 'btns');
    box.append(actions, status);
    const say = (text) => { status.hidden = !text; status.textContent = text ?? ''; };

    if (item.status === 'Cancelled') return box;
    if (item.block) {
      say(item.block.message);
      return box;
    }
    if (!item.canCancel) return box;
    if (item.cancelPending) say(RECENT_TEXT.pending);

    const start = button('secondary', RECENT_TEXT.cancel);
    actions.append(start);
    if (inFlight.has(item.importId)) { start.disabled = true; say(RECENT_TEXT.saving); }

    start.addEventListener('click', () => {
      if (inFlight.has(item.importId)) return;
      const confirmBox = make('div', 'confirm recent-confirm');
      confirmBox.append(make('p', null, RECENT_TEXT.confirmText(Number(item.operationCount) || 0, Number(item.editedCount) || 0)));
      const row = make('div', 'actions');
      const yes = button('primary', RECENT_TEXT.confirmYes);
      const no = button('secondary', RECENT_TEXT.confirmNo);
      row.append(no, yes);
      confirmBox.append(row);
      actions.replaceChildren(confirmBox);
      no.addEventListener('click', () => { actions.replaceChildren(start); start.focus?.(); });
      yes.addEventListener('click', () => { run(); });
      yes.focus?.();
    });

    async function run() {
      if (inFlight.has(item.importId)) return;
      inFlight.add(item.importId);
      const builtIn = generation;
      actions.replaceChildren(start);
      start.disabled = true;
      box.className = 'st recent-item';
      say(RECENT_TEXT.saving);
      try {
        await cancelImport({ importId: item.importId });
      } catch (error) {
        inFlight.delete(item.importId);
        if (destroyed) return;
        if (builtIn !== generation) { reload(); return; }
        const code = errorCode(error);
        const message = typeof error?.message === 'string' && error.name === 'ImportCancelError' ? error.message : RECENT_TEXT.failed;
        say(code ? `${message} (код: ${code})` : message);
        box.className = 'st err recent-item';
        start.disabled = false;
        return;
      }
      inFlight.delete(item.importId);
      if (destroyed) return;
      onCancelled?.({ importId: item.importId });
      reload();
    }
    return box;
  }

  function showError() {
    const box = make('div', 'st err');
    box.setAttribute('role', 'alert');
    box.append(make('p', null, RECENT_TEXT.loadError));
    const actions = make('div', 'btns');
    const retry = button('secondary', RECENT_TEXT.retry);
    retry.addEventListener('click', () => { reload(); });
    actions.append(retry);
    box.append(actions);
    list.replaceChildren(box);
    card.hidden = false;
  }

  /** Промис не отклоняется. */
  async function reload() {
    if (destroyed) return;
    generation += 1;
    const id = generation;
    let items;
    try {
      items = await loadRecentImports();
    } catch {
      if (!destroyed && id === generation) showError();
      return;
    }
    if (destroyed || id !== generation) return;
    if (!Array.isArray(items)) { showError(); return; }
    list.replaceChildren(...items.map(buildItem));
    card.hidden = items.length === 0;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    card.remove();
  }

  if (autoload) reload();
  return Object.freeze({ reload, destroy, isBusy: () => inFlight.size > 0 });
}
