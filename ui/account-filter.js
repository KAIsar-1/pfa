/**
 * Фильтр по счетам: кнопка и окно со списком. Скрытые счета в нём не предлагаются.
 * createAccountFilter({ dialogs, accounts, onChange }) -> { node, update, drop }; accounts — Set выбранных ключей, пустой = все.
 */
export function createAccountFilter({ dialogs, accounts, onChange }) {
  const { make, button } = dialogs;
  let options = [];
  const node = button('field account-filter', undefined, open);
  node.setAttribute('aria-haspopup', 'dialog');

  function open() {
    const rows = options.map(([key, label]) => {
      const row = make('label', 'check is-option');
      const input = make('input');
      input.type = 'checkbox';
      input.checked = accounts.has(key);
      input.addEventListener('change', () => { if (input.checked) accounts.add(key); else accounts.delete(key); onChange(); });
      row.append(input, make('span', null, label));
      return row;
    });
    dialogs.open({
      title: 'Счета', body: rows, returnFocus: () => node,
      foot: (view) => [button('secondary', 'Все счета', () => { accounts.clear(); onChange(); view.close(); }), button('primary', 'Готово', view.close)],
    });
  }

  return Object.freeze({
    node,
    /** Убрать из выбора счета, которых больше нет или которые скрыли. */
    drop(labels, hidden) { for (const key of [...accounts]) if (!labels.has(key) || hidden.has(key)) accounts.delete(key); },
    update(labels, hidden) {
      options = [...labels].filter(([key]) => !hidden.has(key));
      const names = [...accounts].map((key) => labels.get(key));
      const text = names.length === 0 ? 'Все счета' : names.length === 1 ? names[0] : `Счетов: ${names.length}`;
      const arrow = make('span', null, '▾');
      arrow.setAttribute('aria-hidden', 'true');
      node.replaceChildren(make('span', 'account-name', text), arrow);
      node.setAttribute('aria-label', `Фильтр по счетам: ${text}`);
      node.className = `field account-filter${names.length ? ' is-on' : ''}`;
      node.hidden = options.length < 2;
    },
  });
}
