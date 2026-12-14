// Обычный скрипт в <head>: ставит сохранённую тему до первой отрисовки (см. js/theme.js, ключ тот же).
try {
  const theme = localStorage.getItem('pfa.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
} catch { /* хранилище недоступно: тема системы */ }
