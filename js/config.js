// Публичные настройки приложения. Здесь нет и не должно быть секретов:
// Client ID и ID таблицы не секретны, а Client Secret, токены и ключи API сюда не добавлять.
// CLIENT_ID и адрес сайта не секретны и нужны сайту на GitHub Pages, поэтому они в репозитории.
// ID таблицы здесь только заглушка: его задают на каждом устройстве ссылкой в разделе «Подключение» (W27).
// Локальная копия может отличаться:
// git update-index --skip-worktree js/config.js (тест config-committed заметит, если в коммит попадёт настоящий ID таблицы).

export const CONFIG = Object.freeze({
  // OAuth Client ID (Google Cloud Console, тип «Web application»), вида ....apps.googleusercontent.com
  CLIENT_ID: '981550740129-m70uha701v0fv0jon4equ1r98580edaj.apps.googleusercontent.com',
  // ID таблицы Google Sheets: часть адреса между /d/ и /edit
  SPREADSHEET_ID: 'REPLACE_WITH_SPREADSHEET_ID',
  // Адрес приложения на GitHub Pages (Authorized JavaScript origin), без пути, вида https://<user>.github.io
  PAGES_URL: 'https://kaisar-1.github.io',
});

/** Названия незаполненных обязательных настроек (пустой массив, если всё задано). */
export function missingConfig(config = CONFIG) {
  return ['CLIENT_ID', 'SPREADSHEET_ID', 'PAGES_URL'].filter((key) => !String(config[key] ?? '').trim());
}
