// PDF.js loader. Install pdfjs-dist in the project to test extraction from raw PDF.
// The test suite also ships positioned text extracted from the same golden PDF,
// so parser/layout regression tests can run without PDF.js; that fallback does
// NOT validate PDF.js itself.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
let pdfjsUrl = null;
try {
  pdfjsUrl = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href;
} catch {
  // Optional dependency is absent; caller can use the committed positioned fixture.
}

export function isPdfjsAvailable() {
  return Boolean(pdfjsUrl);
}

export async function loadPdfPages(pdfPath) {
  if (!pdfjsUrl) {
    throw new Error('pdfjs-dist is not installed. Install it to load raw PDF files.');
  }
  const pdfjsLib = await import(pdfjsUrl);
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const doc = await pdfjsLib.getDocument({ data, disableFontFace: true }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push({
      pageNumber: i,
      items: content.items.map((it) => ({
        str: it.str, width: it.width, height: it.height, transform: it.transform,
      })),
    });
  }
  return pages;
}
