// Публичные настройки приложения. Здесь нет и не должно быть секретов:
// Client ID и ID таблицы не секретны, а Client Secret, токены и ключи API сюда не добавлять.
// В репозитории — заглушки REPLACE_WITH_…. Настоящие значения держите только в локальной копии:
// git update-index --skip-worktree js/config.js (тест config-committed заметит, если они попадут в коммит).

export const CONFIG = Object.freeze({
  // OAuth Client ID (Google Cloud Console, тип «Web application»), вида ....apps.googleusercontent.com
  CLIENT_ID: 'REPLACE_WITH_CLIENT_ID.apps.googleusercontent.com',
  // ID таблицы Google Sheets: часть адреса между /d/ и /edit
  SPREADSHEET_ID: 'REPLACE_WITH_SPREADSHEET_ID',
  // Адрес приложения на GitHub Pages (Authorized JavaScript origin), без пути, вида https://<user>.github.io
  PAGES_URL: 'http://localhost:8000',
});

/** Названия незаполненных обязательных настроек (пустой массив, если всё задано). */
export function missingConfig(config = CONFIG) {
  return ['CLIENT_ID', 'SPREADSHEET_ID', 'PAGES_URL'].filter((key) => !String(config[key] ?? '').trim());
}
