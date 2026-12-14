/**
 * W18: блок «Возможные дубликаты» (QUEUE-9) на экране «Требуют проверки» (QUEUE-17).
 *
 * mountDuplicatesReview({ root, documentRef, loadPossibleDuplicates, resolveDuplicate, onResolved })
 *   -> { reload, destroy }
 *
 * loadPossibleDuplicates() -> [{ duplicateCheckId, newTx, existingTx }] (js/duplicate-review.js);
 * resolveDuplicate({ duplicateCheckId, decision }) записывает решение. Сеть и токен модуль не знает.
 * Пока пар нет, блок скрыт. Весь текст выводится через textContent.
 */
import { formatAmount, parseDate } from './operations-model.js';

const DASH = '—';

export const REVIEW_TEXT = Object.freeze({
  title: 'Возможные дубликаты',
  intro: 'Эти операции записаны, но совпадают с уже существующими по дате, сумме и направлению. Решите по каждой паре.',
  count: 'Ждут решения',
  newLabel: 'Новая',
  existingLabel: 'Уже была',
  missing: 'операция не найдена в таблице',
  notDuplicate: 'Не дубликат',
  duplicate: 'Дубликат — исключить новую',
  duplicateHint: 'Новая операция не удаляется: она получает статус Archived и перестаёт учитываться. Вернуть можно в таблице, поставив Status Confirmed.',
  saving: 'Сохраняем решение…',
  archived: 'уже исключена',
  archivedNew: 'Новая операция уже исключена прошлой попыткой — нажмите «Дубликат», чтобы завершить решение.',
  transferLinked: 'Новая операция связана с переводом: исключить её здесь нельзя.',
  loadError: 'Не удалось загрузить возможные дубликаты.',
  retry: 'Повторить',
});

/** Код ошибки для сообщения: только техническое имя, без значений ячеек. */
function errorCode(error) {
  const code = error?.reason ?? error?.code ?? error?.name;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z_]{2,40}$/.test(code) ? code : null;
}

function describe(tx) {
  if (!tx) return null;
  const date = parseDate(tx.date);
  const amount = formatAmount({ Amount: tx.amount, Direction: tx.direction, Currency: tx.currency });
  const description = typeof tx.description === 'string' && tx.description.trim() ? tx.description.trim() : DASH;
  return { date: date ? date.text : DASH, amount: amount ? amount.text : DASH, description, archived: tx.status === 'Archived' };
}

export function mountDuplicatesReview({ root, documentRef = document, loadPossibleDuplicates, resolveDuplicate, onResolved, autoload = true } = {}) {
  if (!root || typeof root.replaceChildren !== 'function') throw new TypeError('root обязателен.');
  if (typeof loadPossibleDuplicates !== 'function' || typeof resolveDuplicate !== 'function') {
    throw new TypeError('loadPossibleDuplicates и resolveDuplicate должны быть функциями.');
  }
  const make = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const card = make('section', 'card duplicates-review');
  card.setAttribute('aria-label', REVIEW_TEXT.title);
  card.hidden = true;
  const countEl = make('span', 'pill warn duplicates-count', '');
  const head = make('div', 'section-head');
  const titles = make('div');
  titles.append(make('h2', 'duplicates-title', REVIEW_TEXT.title), make('p', 'muted', REVIEW_TEXT.intro));
  head.append(titles, countEl);
  const list = make('div', 'duplicates-list');
  card.append(head, list, make('p', 'muted tiny duplicates-hint', REVIEW_TEXT.duplicateHint));
  root.replaceChildren(card);

  let generation = 0;
  let destroyed = false;
  let remaining = 0;
  // Пары, по которым решение ещё записывается: после перезагрузки списка их кнопки остаются выключены.
  const inFlight = new Set();

  function setCount(total) {
    remaining = total;
    countEl.textContent = `${REVIEW_TEXT.count}: ${total}`;
    card.hidden = total === 0;
  }

  function txLine(label, tx) {
    const line = make('div', 'duplicate-tx');
    const view = describe(tx);
    line.append(make('span', 'duplicate-label', label));
    if (!view) {
      line.append(make('span', 'duplicate-desc is-missing', REVIEW_TEXT.missing));
      return line;
    }
    line.append(
      make('span', 'duplicate-date', view.date),
      make('span', 'duplicate-amount', view.amount),
      make('span', 'duplicate-desc', view.description),
    );
    if (view.archived) line.append(make('span', 'pill duplicate-archived', REVIEW_TEXT.archived));
    return line;
  }

  function buildItem(item) {
    const box = make('div', 'st duplicate-item');
    box.setAttribute('role', 'group');
    box.append(txLine(REVIEW_TEXT.newLabel, item.newTx), txLine(REVIEW_TEXT.existingLabel, item.existingTx));
    const status = make('p', 'duplicate-status tiny', '');
    status.hidden = true;
    status.setAttribute('role', 'status');
    const actions = make('div', 'btns');
    const keep = make('button', 'secondary', REVIEW_TEXT.notDuplicate);
    keep.type = 'button';
    const exclude = make('button', 'secondary', REVIEW_TEXT.duplicate);
    exclude.type = 'button';
    // Без найденной новой операции исключать нечего; связанную с переводом здесь не исключаем.
    // Уже исключённую новую операцию нельзя объявить «Не дубликатом»: только завершить «Дубликат».
    const canExclude = Boolean(item.newTx) && !item.newTx.transferLinked;
    const canKeep = item.newTx?.status !== 'Archived';
    const enable = () => { keep.disabled = !canKeep; exclude.disabled = !canExclude; };
    enable();
    actions.append(keep, exclude);
    box.append(actions, status);
    const note = !canKeep ? REVIEW_TEXT.archivedNew : item.newTx?.transferLinked ? REVIEW_TEXT.transferLinked : '';
    if (note) { status.hidden = false; status.textContent = note; }
    if (inFlight.has(item.duplicateCheckId)) {
      keep.disabled = true; exclude.disabled = true;
      status.hidden = false; status.textContent = REVIEW_TEXT.saving;
    }

    async function decide(decision) {
      if (inFlight.has(item.duplicateCheckId)) return;
      inFlight.add(item.duplicateCheckId);
      const builtIn = generation;
      keep.disabled = true; exclude.disabled = true;
      status.hidden = false;
      status.textContent = REVIEW_TEXT.saving;
      box.className = 'st duplicate-item';
      try {
        await resolveDuplicate({ duplicateCheckId: item.duplicateCheckId, decision });
      } catch (error) {
        inFlight.delete(item.duplicateCheckId);
        if (destroyed) return;
        // Список перестроен во время записи: показываем свежее состояние, а не старую карточку.
        if (builtIn !== generation) { reload(); return; }
        const code = errorCode(error);
        const message = typeof error?.message === 'string' && error.name === 'DuplicateReviewError' ? error.message : 'Решение не сохранено. Обновите список и повторите.';
        status.textContent = code ? `${message} (код: ${code})` : message;
        box.className = 'st err duplicate-item';
        enable();
        return;
      }
      inFlight.delete(item.duplicateCheckId);
      if (destroyed) return;
      if (builtIn !== generation) { reload(); onResolved?.({ duplicateCheckId: item.duplicateCheckId, decision }); return; }
      box.remove();
      setCount(Math.max(0, remaining - 1));
      onResolved?.({ duplicateCheckId: item.duplicateCheckId, decision });
    }
    keep.addEventListener('click', () => { decide('NotDuplicate'); });
    exclude.addEventListener('click', () => { decide('Duplicate'); });
    return box;
  }

  function showError() {
    const box = make('div', 'st err');
    box.setAttribute('role', 'alert');
    box.append(make('p', null, REVIEW_TEXT.loadError));
    const actions = make('div', 'btns');
    const retry = make('button', 'secondary', REVIEW_TEXT.retry);
    retry.type = 'button';
    retry.addEventListener('click', () => { reload(); });
    actions.append(retry);
    box.append(actions);
    list.replaceChildren(box);
    countEl.textContent = '';
    card.hidden = false;
  }

  /** Промис не отклоняется. */
  async function reload() {
    if (destroyed) return;
    generation += 1;
    const id = generation;
    let items;
    try {
      items = await loadPossibleDuplicates();
    } catch {
      if (!destroyed && id === generation) showError();
      return;
    }
    if (destroyed || id !== generation) return;
    if (!Array.isArray(items)) { showError(); return; }
    list.replaceChildren(...items.map(buildItem));
    setCount(items.length);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    card.remove();
  }

  if (autoload) reload();
  return Object.freeze({ reload, destroy });
}
