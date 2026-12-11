// PDF Engine (ТЗ, модуль 4): читает PDF локально и отдаёт текст с координатами.
// Файл никуда не отправляется. Содержимое выписки не пишется в логи и в тексты ошибок.
//
// PDF.js передаётся снаружи (в браузере это глобальный pdfjsLib, в тестах — pdfjs-dist),
// поэтому модуль не привязан к конкретной версии и проверяется в Node.

export class PdfReadError extends Error {
  /** @param {'EMPTY'|'NOT_PDF'|'PASSWORD'|'NO_TEXT_LAYER'|'NO_PDFJS'|'FAILED'} code */
  constructor(code, message) {
    super(message);
    this.name = 'PdfReadError';
    this.code = code;
  }
}

/** Указывает PDF.js, где лежит worker. Нужно в браузере; в Node не требуется. */
export function configurePdfWorker(pdfjsLib, workerSrc) {
  const options = pdfjsLib?.GlobalWorkerOptions;
  if (options && workerSrc && !options.workerSrc) options.workerSrc = workerSrc;
}

async function toBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (source && typeof source.arrayBuffer === 'function') return new Uint8Array(await source.arrayBuffer()); // File / Blob
  throw new PdfReadError('NOT_PDF', 'Не удалось прочитать файл: ожидается PDF.');
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Читает PDF и возвращает страницы в формате, который ждёт парсер банка.
 *
 * @param {File|Blob|ArrayBuffer|Uint8Array} source
 * @param {{pdfjsLib?: object, workerSrc?: string}} [options]
 * @returns {Promise<{pages: Array<{pageNumber:number, items:Array}>, pageCount:number, fileSize:number, fileHash:string}>}
 *          fileSize и fileHash нужны для ImportLog (ТЗ, п. 6.3).
 */
export async function readPdf(source, { pdfjsLib = globalThis.pdfjsLib, workerSrc } = {}) {
  if (!pdfjsLib?.getDocument) {
    throw new PdfReadError('NO_PDFJS', 'PDF.js не загружен.');
  }
  configurePdfWorker(pdfjsLib, workerSrc);

  const bytes = await toBytes(source);
  if (bytes.length === 0) throw new PdfReadError('EMPTY', 'Файл пустой.');
  if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') {
    throw new PdfReadError('NOT_PDF', 'Файл не похож на PDF.');
  }

  // PDF.js забирает переданный буфер себе, поэтому хеш считаем до чтения и по копии.
  const fileHash = await sha256Hex(bytes);
  const fileSize = bytes.length;

  let doc;
  try {
    doc = await pdfjsLib.getDocument({ data: bytes.slice(), disableFontFace: true, isEvalSupported: false }).promise;
  } catch (error) {
    if (error?.name === 'PasswordException') {
      throw new PdfReadError('PASSWORD', 'PDF защищён паролем. Снимите защиту и загрузите файл снова.');
    }
    throw new PdfReadError('FAILED', 'Не удалось открыть PDF: файл повреждён или не поддерживается.');
  }

  const pages = [];
  let itemCount = 0;
  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const items = content.items
        .filter((it) => typeof it.str === 'string' && Array.isArray(it.transform))
        .map((it) => ({ str: it.str, width: it.width, height: it.height, transform: it.transform }));
      itemCount += items.filter((it) => it.str.trim()).length;
      pages.push({ pageNumber, items });
    }
  } catch {
    throw new PdfReadError('FAILED', 'Не удалось прочитать страницы PDF.');
  } finally {
    await doc.destroy?.();
  }

  // Скан без текстового слоя: OCR не входит в v1.0 (ТЗ, раздел 20).
  if (itemCount === 0) {
    throw new PdfReadError('NO_TEXT_LAYER', 'В PDF нет текстового слоя (похоже на скан). Распознавание сканов в версии 1.0 не поддерживается.');
  }

  return { pages, pageCount: pages.length, fileSize, fileHash };
}
