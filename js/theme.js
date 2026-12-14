// Тема оформления: «как в системе», светлая или тёмная. Выбор хранится в localStorage этого браузера
// (ключ pfa.theme), на страницу попадает как атрибут data-theme у <html>; цвета — в css/app.css.
// До загрузки модулей тот же ключ читает js/theme-boot.js, чтобы экран не мигал чужой темой.
export const THEME_KEY = 'pfa.theme';
export const THEMES = Object.freeze(['system', 'light', 'dark']);

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; } // доступ может быть запрещён настройками браузера
}

export function createThemeSetting({ storage = defaultStorage(), target = globalThis.document?.documentElement ?? null } = {}) {
  let current = 'system';
  try {
    const saved = storage?.getItem(THEME_KEY);
    if (THEMES.includes(saved)) current = saved;
  } catch { /* хранилище недоступно: остаётся тема системы */ }

  function apply() {
    if (!target) return;
    if (current === 'system') target.removeAttribute('data-theme');
    else target.setAttribute('data-theme', current);
  }

  return Object.freeze({
    get: () => current,
    apply,
    /** Неизвестное значение — ошибка. Если хранилище недоступно, тема действует до закрытия страницы. */
    set(theme) {
      if (!THEMES.includes(theme)) throw new RangeError('Неизвестная тема.');
      current = theme;
      apply();
      try {
        if (theme === 'system') storage?.removeItem(THEME_KEY);
        else storage?.setItem(THEME_KEY, theme);
      } catch { /* см. выше */ }
    },
  });
}
