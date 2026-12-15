// Весь текст PDF одной строкой: для detect() парсеров (какой банк). Только чтение, ничего не хранит.
export function pagesText(pages) {
  return (Array.isArray(pages) ? pages : [])
    .flatMap((page) => (Array.isArray(page?.items) ? page.items : []).map((item) => item?.str ?? ''))
    .join(' ');
}
