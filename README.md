# Personal Finance Analyzer — UI и безопасные fixtures

Автор: chatgpt work

## Состав пакета

- `scripts/anonymize-fixture.mjs` — локальное обезличивание positioned-text fixture Kaspi Gold.
- `.gitignore` — исключение реальных банковских документов, экспортов и секретов.
- `docs/PRE-PUBLISH-CHECKLIST.md` — чек-лист, включая историю Git.
- `docs/MOBILE-UI-MOCKUPS.md` — описание макетов и сценариев.
- `public/ui-mockups.html` — интерактивный responsive-прототип экранов Банки, Операции, Аналитика и Настройки; стартовый экран — Главная.
- `docs/MOBILE-SAFARI-TEST-PLAN.md` — тест-план телефона и Safari.
- `anonymized.positioned-pages.json` — пример синтетизированного fixture без исходного PDF.
- `anonymized.positioned-pages.report.json` — отчёт скрипта.

## Обезличивание fixture

Скрипт запускается локально. Никакие файлы не отправляются в сеть.

```bash
# Вариант 1: уже извлечённый PDF.js positioned-pages JSON из внешнего приватного каталога
node scripts/anonymize-fixture.mjs \
  --input "$PFA_PRIVATE_FIXTURES_DIR/gold_statement.positioned-pages.json" \
  --output fixtures/anonymized/anonymized.positioned-pages.json \
  --seed demo

# Вариант 2: локальный PDF (нужен PDF.js)
npm install --save-dev pdfjs-dist
node scripts/anonymize-fixture.mjs \
  --input "$PFA_PRIVATE_FIXTURES_DIR/gold_statement.pdf" \
  --output fixtures/anonymized/anonymized.positioned-pages.json \
  --seed demo
```

Скрипт создаёт positioned-pages JSON и JSON-отчёт, не новый PDF. Сохраняются число страниц и text items, координаты, расположение колонок, переносы строк и разрывы страниц/таблицы. Имена, описания, суммы, реквизиты счёта/карты и номер справки заменяются; суммы операций, сводные итоги и остаток пересчитываются.

Важно: PDF.js extraction сохраняет текстовые позиции, но это не побайтовая копия исходного PDF и не гарантия визуального совпадения шрифтов. Перед публикацией проверьте fixture автоматическими тестами и поиском исходных персональных значений. Не используйте этот скрипт как инструмент юридического или банковского redaction оригинального PDF.

### Результат контрольного запуска

На локальном positioned fixture из тестового архива скрипт обработал 4 страницы и 96 операций. После обезличивания Kaspi Parser повторно распознал 96 операций, 0 предупреждений; извлечённые сводные доходы/расходы совпали с пересчитанными значениями.

## UI-прототип

Откройте `public/ui-mockups.html` локально в браузере. Ширина до 760 px переключает прототип на мобильную компоновку с нижней навигацией; на широком экране используется боковая навигация. Макеты показывают тёмную тему по умолчанию, переключение темы, плотность таблиц и русский интерфейс.

Это UI-прототип на демонстрационных значениях, не подключённый к банковским данным и бизнес-логике приложения.

## Встраивание в существующий репозиторий

1. Скопируйте `scripts/`, `docs/`, `public/` и `.gitignore`.
2. Объедините script `anonymize:fixture` с текущим `package.json`, не затирая существующие scripts и зависимости.
3. Не добавляйте в Git исходный PDF, CSV/XLSX-экспорт или исходный fixture, содержащий реальные данные.
4. Запустите `npm test` и тест-план из `docs/MOBILE-SAFARI-TEST-PLAN.md`.
5. Перед публикацией выполните каждый пункт `docs/PRE-PUBLISH-CHECKLIST.md`.

## Подпись

Автор: chatgpt work

## Безопасное редактирование Google Sheets

Рабочие листы `Transactions`, `ChangeLog`, `ImportLog`, `ImportDuplicates`, `Categories`, `Accounts`, `Transfers`, `Budgets`, `Rules` и `Settings` нельзя вручную сортировать, вставлять или удалять в них строки. Изменения выполняются через приложение, чтобы сохранить UUID-ключи, связи и журнал изменений. Если приложение обнаруживает сдвиг строки, несовпадение ключа или конфликт `UpdatedAt`, запись останавливается; автоматическая перезапись и слияние не выполняются.

Автор: chatgpt work
