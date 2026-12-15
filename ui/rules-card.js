/**
 * QUEUE-20 (W70): «Правила категорий» в «Настройках» — список, включение и форма правила.
 * mountRulesCard({ card, actions, dialogs, edit, editor, state, openFile }) -> { setRows, render }; state() -> { categories }
 *   edit — operation-editor.js: запись, повтор, «Отменить» и окно категорий общие для всех правок.
 *   openFile() -> Promise<{ name, bytes } | null> — выбор файла CSV («Загрузить из файла»); по умолчанию — окно браузера.
 */
import { PATTERN_MAX, PATTERN_MIN, TRANSFER_RULE, invertRules, isPattern, readRules, ruleKey } from '../js/rules.js';
import { OLD_NAMES, decodeFile, groupRuleFile, nameKey, parseRuleFile, ruleChanges, usableRows } from '../js/rule-file.js';

const KINDS = [['Expense', 'Расходы'], ['Income', 'Доходы'], ['Transfer', 'Переводы: не доход и не расход']];
const TRANSFER_TEXT = 'Не доход и не расход';
const FIELD_TEXT = { Contains: 'Если в описании из выписки есть', Exact: 'Если описание из выписки', StartsWith: 'Если описание из выписки начинается с' };
const MATCH_NOTES = { Exact: 'описание целиком', StartsWith: 'начало описания' };
const cell = (value) => (value == null ? '' : String(value));
const plain = ({ pattern, type, categoryId, isOn, match }) => ({ pattern, type, categoryId, isOn, match });
const rulesText = (count) => `${count} ${count % 10 === 1 && count % 100 !== 11 ? 'правило' : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? 'правила' : 'правил'}`;

export function mountRulesCard({ card, actions, dialogs, edit, editor, state, openFile = null }) {
  const { make, button } = dialogs;
  let rules = [];
  const openers = new Map(); // id правила -> кнопка правила
  const add = button('secondary', '+ Правило', () => open(null));
  add.setAttribute('aria-haspopup', 'dialog');
  const fromFile = button('secondary', 'Загрузить из файла', () => chooseFile());
  fromFile.setAttribute('aria-haspopup', 'dialog');
  actions.append(fromFile, add);
  const search = make('input', 'field rule-search');
  search.type = 'search';
  search.placeholder = 'Найти правило';
  search.setAttribute('aria-label', 'Найти правило');
  search.setAttribute('autocomplete', 'off');
  search.addEventListener('input', () => render());
  const list = make('div', 'rule-list');
  const broken = make('p', 'muted tiny');
  card.append(search, list, broken);
  let expanded = ''; // раскрыта одна категория: ключ группы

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

  const groupKey = (rule) => (rule.type === 'Transfer' ? TRANSFER_RULE : rule.categoryId);
  const groupTag = (key) => (key === TRANSFER_RULE ? make('span', 'cat', TRANSFER_TEXT) : edit.categoryTag(key));
  const fold = (value) => cell(value).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g, 'е');

  /** Правила по категориям: сначала категории, где правил больше. Поиск показывает правила всех категорий сразу. */
  function render() {
    openers.clear();
    search.hidden = rules.length === 0;
    if (!rules.length) { list.replaceChildren(make('p', 'muted', 'Правил пока нет.')); return; }
    const query = fold(search.value).trim();
    if (query) {
      const found = rules.filter((rule) => fold(rule.pattern).includes(query));
      list.replaceChildren(...(found.length ? found.map((rule) => ruleRow(rule, true)) : [make('p', 'muted', 'Ничего не нашлось.')]));
      return;
    }
    const groups = new Map();
    for (const rule of rules) groups.set(groupKey(rule), [...(groups.get(groupKey(rule)) ?? []), rule]);
    const order = [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    list.replaceChildren(...order.map(([key, own]) => groupNode(key, own)));
  }

  function groupNode(key, own) {
    const box = make('div', 'rule-cat');
    const isOpen = expanded === key;
    const head = button('rule-cat-head', undefined, () => {
      expanded = isOpen ? '' : key;
      render();
      openers.get(`group:${key}`)?.focus?.({ preventScroll: true });
    });
    head.setAttribute('aria-expanded', String(isOpen));
    const off = own.filter((rule) => !rule.isOn).length;
    const arrow = make('span', 'chev', isOpen ? '▴' : '▾');
    arrow.setAttribute('aria-hidden', 'true');
    head.append(groupTag(key), make('small', 'muted', `${rulesText(own.length)}${off ? `, выключено ${off}` : ''}`), arrow);
    openers.set(`group:${key}`, head);
    box.append(head);
    if (isOpen) {
      const inner = make('div', 'rule-cat-list');
      inner.append(...own.map((rule) => ruleRow(rule, false)));
      box.append(inner);
    }
    return box;
  }

  function ruleRow(rule, withTarget) {
    const row = make('div', 'rule-row');
    const main = button('rule-open', undefined, () => open(rule));
    main.setAttribute('aria-haspopup', 'dialog');
    main.append(make('span', 'rule-text', rule.pattern), ...(MATCH_NOTES[rule.match] ? [make('small', null, MATCH_NOTES[rule.match])] : []));
    if (withTarget) {
      const target = make('span', 'rule-target');
      target.append(make('span', 'muted', '→'), groupTag(groupKey(rule)));
      main.append(target);
    }
    row.append(main, ...(rule.isOn ? [] : [make('span', 'pill', 'выключено')]));
    openers.set(rule.id, main);
    return row;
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
    const sync = () => {
      if (kind.value === 'Transfer') category = TRANSFER_RULE;
      else if (typeOf(category) !== kind.value) category = '';
      categoryWrap.hidden = kind.value === 'Transfer';
      paint();
    };
    kind.addEventListener('change', sync);
    categoryWrap.append(make('span', null, 'Поставить категорию'), pick);
    sync();

    const onLabel = make('label', 'check');
    const onBox = make('input');
    onBox.type = 'checkbox';
    onBox.checked = rule?.isOn ?? true;
    onLabel.append(onBox, make('span', null, 'Включено'));

    const submit = (view) => {
      const wrong = (message, node) => { view.say(message); node.focus?.(); };
      const text = pattern.value.replace(/\s+/g, ' ').trim();
      if (!text) { wrong('Введите текст из описания.', pattern); return; }
      if (!isPattern(text)) { wrong(`Нужно хотя бы ${PATTERN_MIN} буквы или цифры: короткий текст подойдёт к чужим операциям.`, pattern); return; }
      if (!category) { wrong('Выберите категорию.', pick); return; }
      const next = { pattern: text, type: kind.value, categoryId: category, isOn: onBox.checked === true, match };
      expanded = groupKey(next); // после записи видна категория правила
      if (rules.some((other) => other.id !== rule?.id && ruleKey(other) === ruleKey(next))) { wrong('Правило с таким текстом уже есть.', pattern); return; }
      const expected = rule ? plain(rule) : null;
      if (expected && Object.keys(next).every((key) => next[key] === expected[key])) { view.close(); return; }
      store(view, rule ? { id: rule.id, expected, next } : { expected, next }, 'Правило сохранено');
    };
    dialogs.open({
      title: rule ? 'Правило' : 'Новое правило', returnFocus: () => openers.get(rule?.id) ?? add, focus: () => (rule ? null : pattern),
      body: [textWrap, kindWrap, categoryWrap, onLabel, make('p', 'muted tiny field-note', 'Большие и маленькие буквы и знаки препинания не важны. Если подходят два правила, сработает то, где текст длиннее. Правило расхода или дохода делает такой операцией и перевод из выписки.')],
      foot: (view) => [
        rule ? button('danger', 'Удалить', () => store(view, { id: rule.id, expected: plain(rule), next: null }, 'Правило удалено')) : button('secondary', 'Отмена', view.close),
        button('primary', 'Сохранить', () => submit(view)),
      ],
    });
  }

  // ---- «Загрузить из файла» ----

  const pickFile = openFile ?? (() => new Promise((resolve) => {
    const input = make('input');
    input.type = 'file';
    input.accept = '.csv,.txt,text/csv,text/plain';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      resolve(file ? { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null);
    });
    input.click();
  }));

  async function chooseFile() {
    let file;
    try {
      file = await pickFile();
    } catch {
      dialogs.toast('Не удалось прочитать файл.', { error: true });
      return;
    }
    if (!file) return;
    const rows = parseRuleFile(decodeFile(file.bytes));
    if (!rows.length) {
      dialogs.open({ title: 'Загрузить из файла', body: make('p', null, 'В файле нет строк. Нужен CSV: в первом столбце текст из выписки, во втором — категория.'), foot: (view) => button('primary', 'Понятно', view.close), returnFocus: () => fromFile });
      return;
    }
    review(file.name, groupRuleFile(rows, { categories: state().categories, rules }));
  }

  /** Окно проверки: у каждой старой категории — куда она попадёт. */
  function review(fileName, groups) {
    const active = () => state().categories.filter((row) => row.IsActive === true && (row.Type === 'Expense' || row.Type === 'Income'));
    const exists = (kind, name) => active().some((row) => row.Type === kind && nameKey(row.Name) === nameKey(name));
    // Новые категории из словаря — их можно выбрать, хотя в таблице их ещё нет.
    const fresh = [...new Map(Object.values(OLD_NAMES).filter(([name, kind]) => name && kind !== 'Transfer').map(([name, kind]) => [`${kind}|${nameKey(name)}`, [kind, name]])).values()];
    const optionList = () => {
      const own = active().map((row) => [row.Type, cell(row.Name), false]);
      const extra = fresh.filter(([kind, name]) => !exists(kind, name)).map(([kind, name]) => [kind, name, true]);
      return [
        ['', '', 'Не загружать'],
        ...[...own, ...extra].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1], 'ru')).map(([kind, name, isNew]) => [kind, name, `${kind === 'Income' ? 'Доход' : 'Расход'}: ${name}${isNew ? ' (новая)' : ''}`]),
        ['Transfer', '', TRANSFER_TEXT],
      ];
    };
    const summary = make('p', 'muted');
    const count = () => groups.reduce((sum, group) => sum + (['Expense', 'Income', 'Transfer'].includes(group.target.kind) ? usableRows(group).length : 0), 0);
    let save = null;
    const update = () => {
      const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
      summary.textContent = `${fileName}: строк ${total}, правил получится ${count()}. Повторы, короткий текст и правила, которые уже есть, пропускаются.`;
      if (save) { save.textContent = `Загрузить правила: ${count()}`; save.disabled = count() === 0; }
    };
    const groupNode = (group) => {
      const box = make('div', 'rule-group');
      const select = make('select', 'field');
      select.setAttribute('aria-label', `Куда: ${group.oldName}`);
      const options = optionList();
      select.replaceChildren(...options.map(([kind, name, label]) => { const option = make('option', null, label); option.value = `${kind}|${name}`; return option; }));
      // Чего нет среди вариантов (возврат, неизвестная категория), по умолчанию не загружается.
      const found = options.find(([kind, name]) => kind && kind === group.target.kind && nameKey(name) === nameKey(group.target.name));
      group.target = found ? { kind: found[0], name: found[1] } : { kind: '', name: '' };
      select.value = `${group.target.kind}|${group.target.name}`;
      select.addEventListener('change', () => {
        const [kind, ...rest] = select.value.split('|');
        group.target = { kind, name: rest.join('|') };
        update();
      });
      const usable = usableRows(group).length;
      const head = make('div', 'rule-group-head');
      head.append(make('b', null, group.oldName), make('small', 'muted', [group.mark, `строк ${group.rows.length}`, usable !== group.rows.length ? `в правила ${usable}` : ''].filter(Boolean).join(' · ')));
      const details = make('details', 'rule-group-rows');
      details.append(make('summary', null, 'Показать строки'));
      const list = make('ul', 'rule-group-list');
      list.append(...group.rows.map((row) => {
        const item = make('li', row.skip ? 'muted' : null, row.pattern || '(пусто)');
        if (row.skip) item.append(make('small', null, ` — ${row.skip}`));
        else if (row.lost) item.append(make('small', 'rule-lost', ' — «?» вместо буквы'));
        return item;
      }));
      details.append(list);
      box.append(head, select, details);
      return box;
    };
    const nodes = groups.map(groupNode);
    const lost = groups.reduce((sum, group) => sum + group.rows.filter((row) => row.lost && !row.skip).length, 0);
    const lostNote = lost ? make('div', 'st wn') : null;
    if (lostNote) {
      lostNote.setAttribute('role', 'note');
      lostNote.append(make('p', null, `В ${lost} ${lost % 10 === 1 && lost % 100 !== 11 ? 'строке' : 'строках'} вместо букв стоит «?». Так бывает, если файл сохранили не в UTF-8: казахские буквы теряются. Такие правила не найдут операции с этими буквами.`),
        make('p', 'muted tiny', 'Лучше пересохраните файл в Excel как «CSV UTF-8» и загрузите снова. Можно и так: потом исправить текст в окне правила.'));
    }
    dialogs.open({
      title: 'Загрузить правила из файла', kind: 'side', returnFocus: () => fromFile,
      body: [summary, lostNote, make('p', 'muted tiny', 'Правила сработают при загрузке новых выписок; уже записанные операции не изменятся. «Не доход и не расход» — перевод, он не попадёт в «Требуют проверки».'), ...nodes],
      foot: (view) => {
        save = button('primary', '', () => send(view, groups));
        update();
        return [button('secondary', 'Отмена', view.close), save];
      },
    });
  }

  /** Создать недостающие категории, затем записать правила одним действием; «Отменить» удаляет эти правила. */
  function send(view, groups) {
    edit.save(view, {
      message: `Правила загружены: ${groups.reduce((sum, group) => sum + (['Expense', 'Income', 'Transfer'].includes(group.target.kind) ? usableRows(group).length : 0), 0)}`,
      send: async ({ operationId, now }) => {
        let categories = state().categories;
        const ids = new Map();
        for (const group of groups) {
          const { kind, name } = group.target;
          if ((kind !== 'Expense' && kind !== 'Income') || ids.has(nameKey(name))) continue;
          let own = categories.find((row) => row.Type === kind && nameKey(row.Name) === nameKey(name));
          if (!own) ({ category: own, categories } = await editor.createCategory({ name, type: kind }));
          ids.set(nameKey(name), cell(own.CategoryID));
        }
        const changes = ruleChanges(groups, ids);
        const result = await editor.saveRules({ changes, operationId, now });
        return { ...result, categories };
      },
      undo: (result) => ({ send: ({ operationId, now }) => editor.saveRules({ changes: invertRules(result.changes), operationId, now }) }),
    });
  }

  return Object.freeze({ setRows, render });
}
