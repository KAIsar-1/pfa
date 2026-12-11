# Синтетическая Kaspi Gold fixture

`anonymized.positioned-pages.json` — обезличенная positioned-text fixture, полученная локальным запуском `scripts/anonymize-fixture.mjs`.

Скрипт сохраняет структуру страниц, количество text items, координаты, колонки и переносы строк. Он заменяет значения операций, реквизиты и все суммы в блоках остатка, включая отдельную сумму остатка зарплатных денег и валютные эквиваленты в сертификате остатка.

Исходный PDF и исходный extracted JSON хранятся только во внешнем приватном каталоге и не должны попадать в репозиторий или архив проекта. Для повторной генерации используйте файл из `PFA_PRIVATE_FIXTURES_DIR`:

```powershell
node scripts/anonymize-fixture.mjs `
  --input "$env:PFA_PRIVATE_FIXTURES_DIR\gold_statement.pdf" `
  --output "fixtures/anonymized/anonymized.positioned-pages.json" `
  --seed pfa-demo
```

Результат — JSON с позициями текста, а не новый PDF. Перед публикацией fixture должна пройти тесты и проверку внешним Golden Dataset.

Автор: chatgpt work
