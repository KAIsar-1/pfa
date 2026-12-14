/**
 * QUEUE-20 (W72): «Скачать данные» в «Настройках». Файл собирается в браузере и никуда не отправляется.
 *
 * mountExportCard({ card, dialogs, documentRef, saveFile }) -> { setData }
 *   saveFile(name, content, type) — сохранить файл на устройство; тесты подставляют своё.
 */
import { toCsv, toXlsx } from '../js/export-file.js';
import { createAccountFilter } from './account-filter.js';
import { DEFAULT_FILTERS, accountLabels, categoryView, findItems, hasCategory, hiddenAccounts, monthTitle, monthsOf, plural, typeLabel } from './operations-model.js';

const COLUMNS = Object.freeze([
  { title: 'Дата', kind: 'date', width: 12 }, { title: 'Время', kind: 'text', width: 8 }, { title: 'Счёт', kind: 'text', width: 24 },
  { title: 'Описание', kind: 'text', width: 48 }, { title: 'Тип', kind: 'text', width: 14 }, { title: 'Категория', kind: 'text', width: 22 },
  { title: 'Сумма', kind: 'money', width: 16 }, { title: 'Валюта', kind: 'text', width: 8 }, { title: 'Комментарий', kind: 'text', width: 36 },
]);
const FORMATS = [['csv', 'CSV'], ['xlsx', 'Excel (.xlsx)']];
const TYPES = { csv: 'text/csv;charset=utf-8', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const cell = (value) => (value == null ? '' : String(value));
const operations = (count) => `${count} ${plural(count, 'операция', 'операции', 'операций')}`;

/** Операции для файла: только учитываемые, новые сверху. */
export const exportItems = (items, { month = '', accounts = new Set() } = {}) => findItems(items.filter((item) => item.values.Status === 'Confirmed'), { filters: { ...DEFAULT_FILTERS, month }, accounts });

export function exportTable(list, { categories, labels }) {
  const day = (key) => (key ? `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}` : '');
  return {
    columns: COLUMNS,
    rows: list.map((item) => [
      day(item.dateKey), item.timeKey.slice(0, 5), labels.get(item.accountKey) ?? '', cell(item.values.Description),
      typeLabel(item.type), hasCategory(item) ? categoryView(item, categories).text : '', item.signed, item.currency, item.comment,
    ]),
  };
}

function saveToDevice(documentRef, name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = documentRef.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', name);
  documentRef.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function mountExportCard({ card, dialogs, documentRef, saveFile = (...args) => saveToDevice(documentRef, ...args) }) {
  const { make, button } = dialogs;
  const accounts = new Set();
  let data = null; // { items, categories, labels, hidden }
  let found = [];

  function fill(node, options) {
    node.replaceChildren(...options.map(([value, text]) => { const option = make('option', null, text); option.value = value; return option; }));
    node.value = options[0][0];
  }
  function select(title, options) {
    const row = make('label', 'kv');
    const node = make('select', 'field');
    fill(node, options);
    node.addEventListener('change', render);
    row.append(make('span', null, title), node);
    return { row, node };
  }
  const filter = createAccountFilter({ dialogs, accounts, onChange: render });
  const accountRow = make('div', 'kv');
  accountRow.append(make('span', null, 'Счета'), filter.node);
  const period = select('Период', [['', 'Весь период']]);
  const format = select('Формат', FORMATS);
  const note = make('p', 'muted tiny');
  note.setAttribute('aria-live', 'polite');
  const download = button('primary', 'Скачать файл', run);
  const actions = make('div', 'actions');
  actions.append(download);
  card.append(accountRow, period.row, format.row, note, actions);

  function render() {
    if (!data) return;
    filter.update(data.labels, data.hidden);
    accountRow.hidden = filter.node.hidden;
    found = exportItems(data.items, { month: period.node.value, accounts });
    const where = !accounts.size ? 'все счета' : accounts.size === 1 ? data.labels.get([...accounts][0]) : `счетов: ${accounts.size}`;
    note.textContent = found.length
      ? `В файл ${plural(found.length, 'попадёт', 'попадут', 'попадут')} ${operations(found.length)}: ${where}. Исключённые из учёта не попадут. Файл собирается в браузере.`
      : 'За этот период нет операций, которые учитываются.';
    download.disabled = found.length === 0;
  }

  function run() {
    if (!found.length) return;
    const kind = format.node.value;
    try {
      const table = exportTable(found, data);
      saveFile(`pfa-${period.node.value || 'all'}.${kind}`, kind === 'xlsx' ? toXlsx(table) : toCsv(table), TYPES[kind]);
    } catch {
      dialogs.toast('Не удалось собрать файл. Обновите страницу и попробуйте ещё раз.', { error: true });
      return;
    }
    dialogs.toast(`Файл готов: ${operations(found.length)}`);
  }

  return Object.freeze({
    /** Новые данные из таблицы; выбранные счета и период сохраняются, если они ещё есть. */
    setData({ items, categories, accounts: rows }) {
      const labels = accountLabels(items, rows);
      const hidden = hiddenAccounts(rows);
      filter.drop(labels, hidden);
      const chosen = data ? period.node.value : null;
      data = { items, categories, labels, hidden };
      const months = monthsOf(exportItems(items));
      fill(period.node, [...months.map((month) => [month, monthTitle(month)]), ['', 'Весь период']]);
      if (chosen === '' || months.includes(chosen)) period.node.value = chosen;
      render();
    },
  });
}
