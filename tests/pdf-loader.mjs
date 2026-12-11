// Deterministic fixture loader for parser tests. Uses PDF.js for external private
// PDFs when available; otherwise loads the local synthetic positioned-text fixture.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPdfPages as loadWithPdfjs, isPdfjsAvailable } from '../js/pdf-loader.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const POSITIONED_FIXTURE = path.join(DIR, '..', 'fixtures', 'anonymized', 'anonymized.positioned-pages.json');

export function getPdfLoaderMode() {
  return isPdfjsAvailable() ? 'pdfjs-dist' : 'local anonymized positioned-text fixture (PDF.js not exercised)';
}

export function isPdfTestDataAvailable() {
  return isPdfjsAvailable() || fsSync.existsSync(POSITIONED_FIXTURE);
}

export async function loadPdfPages(pdfPath) {
  if (isPdfjsAvailable()) return loadWithPdfjs(pdfPath);
  return JSON.parse(await fs.readFile(POSITIONED_FIXTURE, 'utf8'));
}

export { isPdfjsAvailable };