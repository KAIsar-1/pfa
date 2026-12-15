// QUEUE-16: чтение истории правок из листа ChangeLog. Чистые функции, без сети и зависимостей.
// Событие пишется раньше самой правки, поэтому после сбоя в листе может остаться событие без правки.
// Цепочка «стало -> было» от текущего значения назад такие события пропускает.

export const EDIT_REASON = Object.freeze({
  MANUAL: 'USER_EDIT',           // карточка операции или действие с выбранными
  SIMILAR: 'USER_EDIT_SIMILAR',  // «Изменить и похожие»: категория не считается проставленной вручную
  EXCLUDE: 'USER_EXCLUDED',
  RESTORE: 'USER_RESTORED',
  UNDO: 'USER_UNDO',
  REVIEW: 'USER_REVIEWED',       // QUEUE-17: ответ в «Требуют проверки»
  LINK: 'USER_LINKED_TRANSFER',
  UNLINK: 'USER_UNLINKED_TRANSFER',
  RULE: 'RULE_APPLIED',         // QUEUE-20: категорию новой операции поставило правило
  CREATE: 'USER_CREATED',        // QUEUE-18: строка внесена вручную или создана по нажатию пользователя
});
export const EDITABLE_FIELDS = Object.freeze(['CategoryID', 'Comment', 'Status', 'Type', 'TransferID', 'RelatedTransactionID', 'RelationshipStatus']);
/** QUEUE-18: ещё и эти поля, но только у строк, внесённых вручную (js/cash-account.js, isManualRow). */
export const MANUAL_FIELDS = Object.freeze(['Amount', 'Date', 'Description']);
const HISTORY_FIELDS = [...EDITABLE_FIELDS, ...MANUAL_FIELDS];
/** Значение RelationshipStatus: пользователь ответил, что второй стороны перевода или покупки в таблице нет. */
export const REVIEWED = 'Reviewed';
const text = (value) => (value == null ? '' : String(value));

/** События операции, которые действительно привели к текущему значению поля; новые сверху. */
export function appliedEvents(values, events) {
  const id = text(values?.TransactionID);
  const now = Object.fromEntries(HISTORY_FIELDS.map((field) => [field, text(values?.[field])]));
  const result = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const field = event.Field;
    if (text(event.TransactionID) !== id || !Object.hasOwn(now, field ?? '') || text(event.NewValue) !== now[field]) continue;
    now[field] = text(event.OldValue);
    result.push(event);
  }
  return result;
}

/** Категория проставлена самим пользователем, а не вместе с похожими и не правилом. Отмена возвращает прежний ответ. */
export function isManualCategory(values, events) {
  if (!text(values?.CategoryID)) return false;
  let skip = 0;
  for (const event of appliedEvents(values, events)) {
    if (event.Field !== 'CategoryID') continue;
    if (event.Reason === EDIT_REASON.UNDO) { skip += 1; continue; }
    if (skip > 0) { skip -= 1; continue; }
    return event.Reason !== EDIT_REASON.SIMILAR && event.Reason !== EDIT_REASON.RULE;
  }
  return true; // значение вписано в таблицу руками
}

/** Категория стоит такая, какую при импорте поставило правило. */
export const isRuleCategory = (values, events) => text(values?.CategoryID) !== '' && appliedEvents(values, events).find((event) => event.Field === 'CategoryID')?.Reason === EDIT_REASON.RULE;
/** Нынешнее значение поля поставило правило при импорте (а не пользователь). */
export const isRuleField = (values, events, field) => text(values?.[field]) !== '' && appliedEvents(values, events).find((event) => event.Field === field)?.Reason === EDIT_REASON.RULE;

/** Последнее исключение сделал пользователь: только такую операцию можно вернуть. */
export function isUserExcluded(values, events) {
  if (values?.Status !== 'Archived') return false;
  const last = appliedEvents(values, events).find((event) => event.Field === 'Status');
  if (!last) return false;
  return last.Reason === EDIT_REASON.EXCLUDE || (last.Reason === EDIT_REASON.UNDO && text(last.OldValue) === 'Confirmed');
}
