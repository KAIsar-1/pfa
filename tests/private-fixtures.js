import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRIVATE_FIXTURES_DIR = process.env.PFA_PRIVATE_FIXTURES_DIR
  ? path.resolve(process.env.PFA_PRIVATE_FIXTURES_DIR)
  : null;

const privateDirRelative = PRIVATE_FIXTURES_DIR ? path.relative(projectRoot, PRIVATE_FIXTURES_DIR) : null;
const privateDirIsExternal = Boolean(PRIVATE_FIXTURES_DIR && (privateDirRelative.startsWith('..') || path.isAbsolute(privateDirRelative)));

export const PRIVATE_PDF_PATH = PRIVATE_FIXTURES_DIR
  ? path.join(PRIVATE_FIXTURES_DIR, 'gold_statement.pdf')
  : null;

export const PRIVATE_GOLDEN_PATH = PRIVATE_FIXTURES_DIR
  ? path.join(PRIVATE_FIXTURES_DIR, 'kaspi_golden_dataset_v1_0_1.json')
  : null;

const missingPrivateFiles = [
  ...(PRIVATE_PDF_PATH && !fs.existsSync(PRIVATE_PDF_PATH) ? ['gold_statement.pdf'] : []),
  ...(PRIVATE_GOLDEN_PATH && !fs.existsSync(PRIVATE_GOLDEN_PATH) ? ['kaspi_golden_dataset_v1_0_1.json'] : []),
];

export const PRIVATE_FIXTURES_AVAILABLE = Boolean(
  privateDirIsExternal
  && PRIVATE_PDF_PATH && PRIVATE_GOLDEN_PATH
  && fs.existsSync(PRIVATE_PDF_PATH)
  && fs.existsSync(PRIVATE_GOLDEN_PATH)
);

export const PRIVATE_FIXTURES_SKIP_REASON = !PRIVATE_FIXTURES_DIR
  ? 'локальные PDF и Golden Dataset не настроены; задайте PFA_PRIVATE_FIXTURES_DIR'
  : (!privateDirIsExternal
    ? 'PFA_PRIVATE_FIXTURES_DIR должен указывать на каталог вне репозитория'
    : `во внешнем каталоге отсутствует: ${missingPrivateFiles.join(', ')}`);

export function loadPrivateGolden() {
  if (!PRIVATE_FIXTURES_AVAILABLE) throw new Error(PRIVATE_FIXTURES_SKIP_REASON);
  const value = JSON.parse(fs.readFileSync(PRIVATE_GOLDEN_PATH, 'utf8'));
  if (!value || !Array.isArray(value.rows)) {
    throw new Error('Локальный Golden Dataset должен содержать массив rows.');
  }
  return value;
}

export function getGoldenPdfHash(golden) {
  const candidates = [
    golden.source_sha256,
    golden.sha256,
    golden.pdfSha256,
    golden.pdf_sha256,
    golden.sourcePdfSha256,
    golden.source_pdf_sha256,
    golden.pdf_hash,
    golden.hash,
    golden.fileHash,
    golden.file_hash,
    golden.source?.sha256,
    golden.source?.fileHash,
    golden.pdf?.sha256,
    golden.sourcePdf?.sha256,
  ];
  const hash = candidates.find(value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value));
  if (!hash) throw new Error('В локальном Golden Dataset не найден SHA-256 PDF (64 hex-символа).');
  return hash.toLowerCase();
}

export function amountToMajor(value) {
  if (typeof value === 'number') return value;
  let text = String(value ?? '').replace(/[₸$€₽]/g, '').replace(/[\s\u00a0\u202f]/g, '').trim();
  const comma = text.lastIndexOf(',');
  const dot = text.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) text = comma > dot ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '');
  else if (comma >= 0) text = text.replace(',', '.');
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) throw new Error('В Golden Dataset найдено некорректное поле Amount.');
  return parsed;
}

export function countBy(rows, key) {
  return rows.reduce((counts, row) => {
    const value = row[key] ?? '(empty)';
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}
