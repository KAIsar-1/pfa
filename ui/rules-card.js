/**
 * QUEUE-20 (W70): «Правила категорий» в «Настройках» — список, включение и форма правила.
 * mountRulesCard({ card, actions, dialogs, edit, editor, state }) -> { setRows, render }; state() -> { categories }
 *   edit — operation-editor.js: запись, повтор, «Отменить» и окно категорий общие для всех правок.
 */
import { PATTERN_MAX, PATTERN_MIN, invertRules, isPattern, readRules, ruleKey } from '../js/rules.js';

const KINDS = [['Expense', 'Расходы'], ['Income', 'Доходы']];
const FIELD_TEXT = { Contains: 'Если в описании из выписки есть', Exact: 'Если описание из выписки', StartsWith: 'Если описание из выписки начинается с' };
const MATCH_NOTES = { Exact: 'описание целиком', StartsWith: 'начало описания' };
const cell = (value) => (value == null ? '' : String(value));
const plain = ({ pattern, type, categoryId, isOn, match }) => ({ pattern, type, categoryId, isOn, match });

export function mountRulesCard({ card, actions, dialogs, edit, editor, state }) {
  const { make, button } = dialogs;
  let rules = [];
  const openers = new Map(); // id правила -> { main, input }
  const add = button('secondary', '+ Правило', () => open(null));
  add.setAttribute('aria-haspopup', 'dialog');
  actions.append(add);
  const list = make('div', 'rule-list');
  const broken = make('p', 'muted tiny');
  card.append(list, broken);

  /** Записать изменение; «Отменить» записывает обратное. */
  const store = (view, change, message) => edit.save(view, {
    send: ({ operationId, now }) => editor.saveRules({ changes: [change], operationId, now }), message,
    undo: (result) => ({ send: ({ operationId, now }) => editor.saveRules({ changes: invertRules(result.changes), operationId, now }) }),
  });

  function setRows(rows) {
    const read = readRules(rows);
    rules = read.rules;
    broken.textContent = `Не показано строк листа Rules: ${read.skipped}. В них ошибка или правило другого вида.`;
    broken.hidden = read.skipped === 0;
    render();
  }

  function render() {
    openers.clear();
    list.replaceChildren(...(rules.length ? rules.map(ruleRow) : [make('p', 'muted', 'Правил пока нет.')]));
  }
  function ruleRow(rule) {
    const row = make('div', 'rule-row');
    const main = button('rule-open', undefined, () => open(rule));
    main.setAttribute('aria-haspopup', 'dialog');
    const target = make('span', 'rule-target');
    target.append(make('span', 'muted', '→'), edit.categoryTag(rule.categoryId));
    main.append(make('span', 'rule-text', rule.pattern), ...(MATCH_NOTES[rule.match] ? [make('small', null, MATCH_NOTES[rule.match])] : []), target);
    const label = make('label', 'check is-option');
    const input = make('input');
    input.type = 'checkbox';
    input.checked = rule.isOn;
    input.setAttribute('aria-label', `Включено: ${rule.pattern}`);
    input.addEventListener('change', () => toggle(rule, input.checked === true));
    label.append(input, make('span', null, 'Включено'));
    row.append(main, label);
    openers.set(rule.id, { main, input });
    return row;
  }

  async function toggle(rule, isOn) {
    list.inert = true; // пока идёт запись, другие галочки не нажимаются
    const expected = plain(rule);
    await store(null, { id: rule.id, expected, next: { ...expected, isOn } }, isOn ? 'Правило включено' : 'Правило выключено');
    list.inert = false;
    render(); // после ошибки галочка возвращается на место
    openers.get(rule.id)?.input.focus?.({ preventScroll: true });
  }

  function open(rule) {
    const typeOf = (id) => cell(state().categories.find((row) => cell(row.CategoryID) === id)?.Type);
    let category = rule?.categoryId ?? '';
    const match = rule?.match ?? 'Contains';
    const pattern = make('input', 'field');
    pattern.type = 'text';
    pattern.value = rule?.pattern ?? '';
    pattern.placeholder = 'Например: APTEKA';
    pattern.setAttribute('maxlength', String(PATTERN_MAX));
    pattern.setAttribute('autocomplete', 'off');
    const textWrap = make('label', 'fieldset is-first');
    textWrap.append(make('span', null, FIELD_TEXT[match]), pattern);

    const kind = make('select', 'field');
    kind.replaceChildren(...KINDS.map(([value, text]) => { const option = make('option', null, text); option.value = value; return option; }));
    kind.value = rule?.type || typeOf(category) || 'Expense';
    const kindWrap = make('label', 'fieldset');
    kindWrap.append(make('span', null, 'Для операций'), kind);

    const categoryWrap = make('div', 'fieldset');
    const pick = button('field cat-field', undefined, () => edit.pickCategory({ title: 'Категория', type: kind.value, current: category, onPick: (id) => { category = id; paint(); pick.focus?.(); } }));
    const paint = () => {
      const arrow = make('span', 'chev', '▾');
      arrow.setAttribute('aria-hidden', 'true');
      pick.replaceChildren(category ? edit.categoryTag(category) : make('span', 'muted', 'Выберите категорию'), arrow);
    };
    paint();
    kind.addEventListener('change', () => { if (typeOf(category) !== kind.value) category = ''; paint(); });
    categoryWrap.append(make('span', null, 'Поставить категорию'), pick);

    const submit = (view) => {
      const wrong = (message, node) => { view.say(message); node.focus?.(); };
      const text = pattern.value.replace(/\s+/g, ' ').trim();
      if (!text) { wrong('Введите текст из описания.', pattern); return; }
      if (!isPattern(text)) { wrong(`Нужно хотя бы ${PATTERN_MIN} буквы или цифры: короткий текст подойдёт к чужим операциям.`, pattern); return; }
      if (!category) { wrong('Выберите категорию.', pick); return; }
      const next = { pattern: text, type: kind.value, categoryId: category, isOn: rule?.isOn ?? true, match };
      if (rules.some((other) => other.id !== rule?.id && ruleKey(other) === ruleKey(next))) { wrong('Правило с таким текстом уже есть.', pattern); return; }
      const expected = rule ? plain(rule) : null;
      if (expected && Object.keys(next).every((key) => next[key] === expected[key])) { view.close(); return; }
      store(view, rule ? { id: rule.id, expected, next } : { expected, next }, 'Правило сохранено');
    };
    dialogs.open({
      title: rule ? 'Правило' : 'Новое правило', returnFocus: () => openers.get(rule?.id)?.main ?? add, focus: () => (rule ? null : pattern),
      body: [textWrap, kindWrap, categoryWrap, make('p', 'muted tiny field-note', 'Большие и маленькие буквы и знаки препинания не важны. Если подходят два правила, сработает то, где текст длиннее.')],
      foot: (view) => [
        rule ? button('danger', 'Удалить', () => store(view, { id: rule.id, expected: plain(rule), next: null }, 'Правило удалено')) : button('secondary', 'Отмена', view.close),
        button('primary', 'Сохранить', () => submit(view)),
      ],
    });
  }

  return Object.freeze({ setRows, render });
}
