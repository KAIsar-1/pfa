# Seed data

`Categories.json` and `Categories.csv` contain the same approved V1 dictionary from the stage 2–5 specification. Parent rows have an empty `ParentCategoryID`; subcategory rows point to their parent through `ParentCategoryID`. IDs are stable slugs used as references by Rules and Transactions.

`Rules.csv` contains only general patterns. `Avtobys` is mapped to `Транспорт / Общественный транспорт`. `Аппарат самообслуживания` is mapped to `Прочее / Покупки без определённой категории` with `RequiresReview=true`, because the text alone does not establish the exact purpose of the terminal.

`rules.private.example.csv` is a public structure example with fictional names. It is not a source for actual recipient names. Copy it locally to `rules.private.csv` only after replacing the fictional patterns with the user's three actual recipient patterns in the Google Sheets `Rules` sheet; never commit the private file. The Family rule must be restricted to `Direction=Debit` and applied only after the operation is classified as `Expense`; it must not reclassify `Transfer` or incoming `Credit`.
