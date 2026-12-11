import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readPdf, PdfReadError, configurePdfWorker } from "../js/pdf-engine.js";
import { parseKaspiGoldStatement } from "../parsers/kaspi-gold-adapter.js";
import { loadPdfPages, isPdfjsAvailable } from "./pdf-loader.mjs";
import {
  PRIVATE_FIXTURES_AVAILABLE,
  PRIVATE_FIXTURES_SKIP_REASON,
  PRIVATE_PDF_PATH,
  getGoldenPdfHash,
  loadPrivateGolden,
} from "./private-fixtures.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PDF_PATH = PRIVATE_PDF_PATH;
const PDFJS_PATH = pathToFileURL(
  path.join(
    __dirname,
    "..",
    "node_modules",
    "pdfjs-dist",
    "legacy",
    "build",
    "pdf.mjs"
  )
).href;
const PRIVATE_TEST_SKIP_REASON = !PRIVATE_FIXTURES_AVAILABLE
  ? PRIVATE_FIXTURES_SKIP_REASON
  : (!isPdfjsAvailable() ? "PDF.js not available" : false);

// Fake PDF.js for error paths that cannot be produced with a real file cheaply.
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 fake");
const fakeLib = (impl) => ({ getDocument: impl });

describe("pdf-engine: error handling (no PDF.js needed)", () => {
  test("throws NO_PDFJS when PDF.js is not loaded", async () => {
    await assert.rejects(readPdf(PDF_BYTES, { pdfjsLib: null }), { code: "NO_PDFJS" });
  });

  test("rejects an empty file and a non-PDF file with clear codes", async () => {
    const lib = fakeLib(() => { throw new Error("must not be called"); });
    await assert.rejects(readPdf(new Uint8Array(0), { pdfjsLib: lib }), { code: "EMPTY" });
    await assert.rejects(readPdf(new TextEncoder().encode("hello"), { pdfjsLib: lib }), { code: "NOT_PDF" });
    await assert.rejects(readPdf("not bytes", { pdfjsLib: lib }), { code: "NOT_PDF" });
  });

  test("maps a password-protected PDF to PASSWORD", async () => {
    const lib = fakeLib(() => ({ promise: Promise.reject(Object.assign(new Error("pw"), { name: "PasswordException" })) }));
    await assert.rejects(readPdf(PDF_BYTES, { pdfjsLib: lib }), { code: "PASSWORD" });
  });

  test("maps any other open failure to FAILED without leaking the underlying message", async () => {
    const lib = fakeLib(() => ({ promise: Promise.reject(new Error("secret internal detail")) }));
    await assert.rejects(readPdf(PDF_BYTES, { pdfjsLib: lib }), (e) => {
      assert.equal(e.code, "FAILED");
      assert.ok(!e.message.includes("secret internal detail"));
      return e instanceof PdfReadError;
    });
  });

  test("a PDF with pages but no text (scan) is rejected as NO_TEXT_LAYER", async () => {
    const page = { getTextContent: async () => ({ items: [{ str: "  ", transform: [1, 0, 0, 1, 0, 0] }] }) };
    const doc = { numPages: 2, getPage: async () => page, destroy: async () => {} };
    const lib = fakeLib(() => ({ promise: Promise.resolve(doc) }));
    await assert.rejects(readPdf(PDF_BYTES, { pdfjsLib: lib }), { code: "NO_TEXT_LAYER" });
  });

  test("configurePdfWorker sets the worker once and never overwrites it", () => {
    const lib = { GlobalWorkerOptions: {} };
    configurePdfWorker(lib, "a.js");
    configurePdfWorker(lib, "b.js");
    assert.equal(lib.GlobalWorkerOptions.workerSrc, "a.js");
  });

  test("disables PDF.js eval support in getDocument options", async () => {
    let received;
    const page = { getTextContent: async () => ({ items: [{ str: "text", width: 10, height: 10, transform: [1, 0, 0, 1, 0, 0] }] }) };
    const doc = { numPages: 1, getPage: async () => page, destroy: async () => {} };
    const lib = fakeLib((options) => {
      received = options;
      return { promise: Promise.resolve(doc) };
    });
    await readPdf(PDF_BYTES, { pdfjsLib: lib });
    assert.equal(received.isEvalSupported, false);
    assert.equal(received.disableFontFace, true);
    assert.ok(received.data instanceof Uint8Array);
  });
});

describe("pdf-engine: external private PDF", { skip: PRIVATE_TEST_SKIP_REASON }, () => {
  test("reads the real statement: 4 pages, size, and the SHA-256 recorded in the golden dataset", async () => {
    const pdfjsLib = await import(PDFJS_PATH);
    const bytes = new Uint8Array(fs.readFileSync(PDF_PATH));
    const result = await readPdf(bytes, { pdfjsLib });
    const golden = loadPrivateGolden();
    assert.equal(result.pageCount, 4);
    assert.equal(result.fileSize, bytes.length);
    assert.equal(result.fileHash, getGoldenPdfHash(golden));
  });

  test("accepts a File-like object and an ArrayBuffer, and does not consume the caller's bytes", async () => {
    const pdfjsLib = await import(PDFJS_PATH);
    const buf = fs.readFileSync(PDF_PATH);
    const blob = new Blob([buf]);
    const fromBlob = await readPdf(blob, { pdfjsLib });
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const fromBuffer = await readPdf(ab, { pdfjsLib });
    const golden = loadPrivateGolden();
    assert.equal(fromBlob.fileHash, getGoldenPdfHash(golden));
    assert.equal(fromBuffer.fileHash, getGoldenPdfHash(golden));
    assert.equal(ab.byteLength, buf.length); // buffer still usable by the caller
  });

  test("its output is accepted by the parser exactly like the test loader's output", async () => {
    const pdfjsLib = await import(PDFJS_PATH);
    const { pages } = await readPdf(new Uint8Array(fs.readFileSync(PDF_PATH)), { pdfjsLib });
    const golden = loadPrivateGolden();
    const viaEngine = parseKaspiGoldStatement(pages, { expectedTransactionCount: golden.transaction_count });
    const viaLoader = parseKaspiGoldStatement(await loadPdfPages(PDF_PATH), { expectedTransactionCount: golden.transaction_count });
    assert.equal(viaEngine.parsed.length, golden.transaction_count);
    assert.deepEqual(viaEngine.parsed, viaLoader.parsed);
    assert.deepEqual(viaEngine.expected, viaLoader.expected);
  });
});
