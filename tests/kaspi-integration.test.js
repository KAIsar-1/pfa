import { test, describe, before } from "node:test";
import assert from "node:assert/strict";

import { parseKaspiGoldStatement, DEFAULT_TYPE_MAP } from "../parsers/kaspi-gold-adapter.js";
import { normalizeTransaction, computeFingerprint } from "../js/normalizer.js";
import { validateTransaction, validateImport } from "../js/validator.js";
import { loadPdfPages, isPdfjsAvailable } from "./pdf-loader.mjs";
import {
  PRIVATE_FIXTURES_AVAILABLE,
  PRIVATE_FIXTURES_SKIP_REASON,
  PRIVATE_PDF_PATH,
  amountToMajor,
  loadPrivateGolden,
} from "./private-fixtures.js";

const PDF_PATH = PRIVATE_PDF_PATH;
const PRIVATE_TEST_SKIP_REASON = !PRIVATE_FIXTURES_AVAILABLE
  ? PRIVATE_FIXTURES_SKIP_REASON
  : (!isPdfjsAvailable() ? "PDF.js not available" : false);

function toIsoDate(value) {
  const text = String(value ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{2})\.(\d{2})\.(\d{2})$/);
  return match ? `20${match[3]}-${match[2]}-${match[1]}` : text;
}

const toMinor = value => Math.round(amountToMajor(value) * 100);
const toMajorText = value => amountToMajor(value).toFixed(2);

describe("Kaspi Gold parser -> normalizer -> validator (external private PDF)", { skip: PRIVATE_TEST_SKIP_REASON }, () => {
  let pages;
  let out;
  let golden;
  let normalized;
  let drafts;

  before(async () => {
    golden = loadPrivateGolden();
    pages = await loadPdfPages(PDF_PATH);
    out = parseKaspiGoldStatement(pages, { expectedTransactionCount: golden.transaction_count });
    normalized = out.parsed.map(normalizeTransaction);
    drafts = normalized.map(tx => ({ tx, check: validateTransaction(tx, { today: new Date("2026-12-01T00:00:00Z") }) }));
  });

  test("reads the statement header and reconciles it with the external Golden Dataset", () => {
    assert.equal(out.info.periodStart, toIsoDate(golden.statement_period.from));
    assert.equal(out.info.periodEnd, toIsoDate(golden.statement_period.to));
    assert.equal(out.info.openingBalance, toMajorText(golden.opening_balance));
    assert.equal(out.info.closingBalance, toMajorText(golden.closing_balance_statement));
    assert.equal(out.info.totalCredit, toMajorText(golden.total_credit));
    assert.equal(out.info.totalDebit, toMajorText(golden.total_debit));
    assert.match(out.info.accountNumber, /^KZ\d{2}[A-Z0-9]+$/);
  });

  test("every parsed row passes the normalizer (contract from js/types.js)", () => {
    assert.equal(out.parsed.length, golden.transaction_count);
    assert.equal(normalized.length, golden.transaction_count);
    assert.deepEqual(out.unmapped, []);
    assert.deepEqual(out.warnings, []);
  });

  test("only Transfer rows go to Review; every other row stays Pending with no errors", () => {
    const transfers = drafts.filter(d => d.tx.type === "Transfer");
    const expectedTransfers = (golden.counts_by_source_operation["Перевод"] || 0)
      + (golden.counts_by_source_operation["Перевод на свой"] || 0);
    assert.equal(transfers.length, expectedTransfers);
    assert.ok(transfers.every(d => d.check.status === "Review" && d.check.errors.length === 0));
    const rest = drafts.filter(d => d.tx.type !== "Transfer");
    assert.equal(rest.length, golden.transaction_count - expectedTransfers);
    assert.ok(rest.every(d => d.check.status === "Pending" && !d.check.warnings.length && !d.check.errors.length));
  });

  test("validateImport reconciles with the totals printed in the PDF header: nothing to flag", () => {
    const report = validateImport(normalized, out.expected);
    assert.deepEqual(report.checks, []);
    assert.equal(report.canAutoComplete, true);
    assert.equal(report.totals.count, golden.transaction_count);
    assert.equal(report.totals.debit, toMinor(golden.total_debit));
    assert.equal(report.totals.credit, toMinor(golden.total_credit));
    assert.equal(report.totals.calculatedClosing, toMinor(golden.calculated_closing_balance));
    assert.equal(report.totals.balanceMismatch, 0);
  });

  test("canonical types follow the documented default mapping", () => {
    const byType = {};
    for (const tx of normalized) byType[tx.type] = (byType[tx.type] || 0) + 1;
    const expected = {};
    for (const [sourceType, count] of Object.entries(golden.counts_by_source_operation)) {
      const mapped = DEFAULT_TYPE_MAP[sourceType];
      if (mapped) expected[mapped] = (expected[mapped] || 0) + count;
    }
    assert.deepEqual(byType, expected);
  });

  test("a dropped row is caught by the validator (count, debit and balance)", () => {
    const missingOne = normalized.filter((_, i) => i !== 5);
    const report = validateImport(missingOne, out.expected);
    assert.equal(report.canAutoComplete, false);
    const codes = report.checks.map(c => c.code).sort();
    assert.deepEqual(codes, ["BALANCE_MISMATCH", "COUNT_MISMATCH", "DEBIT_MISMATCH"]);
  });

  test("an unknown bank operation label is reported, not guessed", () => {
    const partialMap = { ...DEFAULT_TYPE_MAP };
    delete partialMap["Покупка"];
    const unknownCount = golden.counts_by_source_operation["Покупка"];
    const res = parseKaspiGoldStatement(pages, { expectedTransactionCount: golden.transaction_count, typeMap: partialMap });
    assert.equal(res.unmapped.length, unknownCount);
    assert.equal(res.parsed.length, golden.transaction_count - unknownCount);
    assert.equal(res.expected.unrecognizedRowCount, unknownCount);
    const report = validateImport(res.parsed.map(normalizeTransaction), res.expected);
    assert.equal(report.canAutoComplete, false);
    assert.ok(report.checks.some(c => c.code === "UNRECOGNIZED_ROWS"));
  });

  test("fails closed when the statement header cannot be read", () => {
    const noHeader = pages.map(p => ({
      ...p,
      items: p.items.filter(it => !/Номер счета|Доступно на/.test(it.str))
    }));
    assert.throws(() => parseKaspiGoldStatement(noHeader), /шапки выписки/);
  });

  test("identical operation records get identical fingerprints (duplicate handling is Duplicate Check's job)", async () => {
    const first = normalized[0];
    const duplicate = { ...first };
    const [a, b] = await Promise.all([computeFingerprint(first), computeFingerprint(duplicate)]);
    assert.equal(a, b);
  });
});
