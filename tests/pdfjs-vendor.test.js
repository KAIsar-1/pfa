// W24 (H1): PDF.js лежит в репозитории (vendor/pdfjs), а не грузится с CDN.
// Хеши фиксируют файлы: любая подмена или обновление видны в тесте и в ревью.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// pdfjs-dist 6.5.438 (npm), legacy/build/pdf.min.mjs и legacy/build/pdf.worker.min.mjs:
// legacy-сборка с полифилами работает и в браузерах без самых новых API; той же сборкой идут тесты парсера.
export const PDFJS_VERSION = '6.5.438';
const PINNED = {
  'vendor/pdfjs/pdf.min.mjs': '522ad2c83bc8a0010e7f0cc60d0892b77c8d2bf2c9702dc12288311d94270f42',
  'vendor/pdfjs/pdf.worker.min.mjs': 'b4c8353ded0d88d2e2009574a29eb4e0c3ff7e942ecdf51ef5f71566a9667f31',
};

test('vendor/pdfjs: файлы совпадают с зафиксированными хешами', () => {
  for (const [rel, hash] of Object.entries(PINNED)) assert.equal(sha256(read(rel)), hash, rel);
  assert.ok(read('vendor/pdfjs/LICENSE').toString('utf8').includes('Apache License'));
});

const installed = path.join(root, 'node_modules', 'pdfjs-dist');
test('vendor/pdfjs совпадает с установленным pdfjs-dist (той же версией идут тесты парсера)', {
  skip: fs.existsSync(path.join(installed, 'package.json')) ? false : 'pdfjs-dist не установлен',
}, () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
  assert.equal(pkg.version, PDFJS_VERSION);
  for (const name of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    assert.equal(sha256(fs.readFileSync(path.join(installed, 'legacy', 'build', name))), PINNED[`vendor/pdfjs/${name}`], name);
  }
});

for (const page of ['index.html', 'import.html']) {
  test(`${page}: PDF.js и его worker берутся из vendor/pdfjs, внешних скриптов нет`, () => {
    const html = read(page).toString('utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi)].map((m) => m[1]);
    assert.ok(scripts.includes('./vendor/pdfjs/pdf.min.mjs'), 'подключён vendor/pdfjs/pdf.min.mjs');
    for (const src of scripts) assert.match(src, /^\.\//, `скрипт ${src} должен быть из репозитория`);
    assert.match(html, /<meta name="pdfjs-worker" content="\.\/vendor\/pdfjs\/pdf\.worker\.min\.mjs">/);
    assert.doesNotMatch(html, /cdnjs|unpkg|jsdelivr/i);
  });
}
