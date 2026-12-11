import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { groupTextItems, detectHeader, resolveColumnPositions } from "../js/layout-engine.js";
import { parseKaspiGoldPages } from "../parsers/kaspi-gold.js";
import { loadPdfPages, isPdfjsAvailable } from "./pdf-loader.mjs";
import {
  PRIVATE_FIXTURES_AVAILABLE,
  PRIVATE_FIXTURES_SKIP_REASON,
  PRIVATE_PDF_PATH,
  amountToMajor,
  getGoldenPdfHash,
  loadPrivateGolden,
} from "./private-fixtures.js";

const PDF_PATH = PRIVATE_PDF_PATH;
const PRIVATE_TEST_SKIP_REASON = !PRIVATE_FIXTURES_AVAILABLE
  ? PRIVATE_FIXTURES_SKIP_REASON
  : (!isPdfjsAvailable() ? "PDF.js not available" : false);

function collapseSpace(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

// --- Synthetic unit tests for the layout engine (no PDF dependency) -----

function item(str, x, y, width) {
  return { str, width, height: 10, transform: [1, 0, 0, 1, x, y] };
}

describe("layout-engine: groupTextItems", () => {
  test("groups items into lines by Y and sorts cells by X within a line", () => {
    const items = [
      item("Операция", 242.96, 333.67, 46.62),
      item("Дата", 59.04, 333.67, 22.47),
      item("29.11.26", 51.78, 317.76, 36.97),
      item("- 1 234,56 ₸", 139.7, 317.76, 51.22),
      item("Сумма", 133.57, 333.67, 31.54),
      item("Детали", 311.54, 333.67, 33.89)
    ];
    const lines = groupTextItems(items);
    assert.equal(lines.length, 2);
    // Top line (higher Y) must come first.
    assert.equal(lines[0].cells.map(c => c.text).join("|"), "Дата|Сумма|Операция|Детали");
    assert.equal(lines[1].cells.map(c => c.text).join("|"), "29.11.26|- 1 234,56 ₸");
  });

  test("does not let a long row drift adjacent rows together (no averaged Y)", () => {
    // Three rows at the real document's row spacing (15.91pt). A buggy
    // implementation that re-averages a line's Y as items are added can
    // drift far enough, across many rows, to merge or split rows
    // incorrectly. Exercise a few rows explicitly.
    const items = [
      item("a", 10, 100, 5),
      item("b", 400, 100, 5),
      item("c", 10, 84.09, 5),
      item("d", 10, 68.18, 5)
    ];
    const lines = groupTextItems(items, { yTolerance: 3 });
    assert.equal(lines.length, 3);
    assert.equal(lines[0].cells.length, 2);
  });

  test("ignores whitespace-only items", () => {
    const items = [item("x", 10, 100, 5), item("   ", 20, 100, 5)];
    const lines = groupTextItems(items);
    assert.equal(lines[0].cells.length, 1);
  });
});

describe("layout-engine: detectHeader / resolveColumnPositions", () => {
  const aliases = {
    date: ["Дата"],
    amount: ["Сумма"],
    type: ["Операция"],
    description: ["Детали", "Описание"]
  };

  test("finds the header line only when every column alias is present", () => {
    const items = [
      item("Пополнения", 48.78, 500.52, 57.17),
      item("+ 2 468,13 ₸", 233.21, 500.52, 67.55),
      item("Дата", 59.04, 333.67, 22.47),
      item("Сумма", 133.57, 333.67, 31.54),
      item("Операция", 242.96, 333.67, 46.62),
      item("Детали", 311.54, 333.67, 33.89)
    ];
    const lines = groupTextItems(items);
    const idx = detectHeader(lines, aliases);
    assert.equal(lines[idx].text, "Дата Сумма Операция Детали");
  });

  test("returns -1 when no line has all four columns (e.g. a cover page)", () => {
    const items = [item("Сумма на счете в теңге", 48.06, 525.95, 109.83)];
    const lines = groupTextItems(items);
    assert.equal(detectHeader(lines, aliases), -1);
  });

  test("resolves distinct X positions for the Операция (type) and Детали (description) columns", () => {
    const items = [
      item("Дата", 59.04, 333.67, 22.47),
      item("Сумма", 133.57, 333.67, 31.54),
      item("Операция", 242.96, 333.67, 46.62),
      item("Детали", 311.54, 333.67, 33.89)
    ];
    const lines = groupTextItems(items);
    const headerIdx = detectHeader(lines, aliases);
    const positions = resolveColumnPositions(lines[headerIdx].cells, aliases);
    assert.equal(positions.date, 59.04);
    assert.equal(positions.amount, 133.57);
    assert.equal(positions.type, 242.96);
    assert.equal(positions.description, 311.54);
    // Regression guard: type and description must never resolve to the
    // same column (that was the original bug — "Операция" matched both).
    assert.notEqual(positions.type, positions.description);
  });
});

// --- kaspi-gold.js unit tests on synthetic pages --------------------------

describe("kaspi-gold: parseKaspiGoldPages on synthetic input", () => {
  function headerItems() {
    return [
      item("Дата", 59.04, 333.67, 22.47),
      item("Сумма", 133.57, 333.67, 31.54),
      item("Операция", 242.96, 333.67, 46.62),
      item("Детали", 311.54, 333.67, 33.89)
    ];
  }

  test("direction comes from the amount's sign, not from the operation label", () => {
    // Regression guard for the original bug where "Перевод"/"Покупка" with a
    // non-negative parsed amount defaulted to Credit.
    const items = [
      ...headerItems(),
      item("29.11.26", 51.78, 317.76, 36.97),
      item("- 1 234,56 ₸", 139.7, 317.76, 51.22),
      item("Перевод", 254.1, 317.76, 38.54),
      item("Тестовый Получатель А", 310.98, 317.76, 70),
      item("28.11.26", 51.78, 301.85, 36.97),
      item("+ 2 345,67 ₸", 137.32, 301.85, 53.61),
      item("Пополнение", 238.19, 301.85, 54.44),
      item("С карты другого банка", 310.98, 301.85, 99.17)
    ];
    const result = parseKaspiGoldPages([{ pageNumber: 2, items }]);
    assert.equal(result.transactions.length, 2);
    assert.equal(result.transactions[0].Direction, "Debit");
    assert.equal(result.transactions[1].Direction, "Credit");
  });

  test("appends a wrapped continuation line to Description, not to the operation type", () => {
    const items = [
      ...headerItems(),
      item("28.11.26", 51.78, 206.39, 36.97),
      item("- 3 456,78 ₸", 134.42, 206.39, 56.51),
      item("Перевод на свой", 217.9, 206.39, 74.74),
      item("Оплата Kaspi Red", 310.98, 206.39, 79.46),
      item("счет", 273.31, 190.48, 19.33)
    ];
    const result = parseKaspiGoldPages([{ pageNumber: 2, items }]);
    assert.equal(result.transactions.length, 1);
    const row = result.transactions[0];
    assert.equal(row.SourceOperationType, "Перевод на свой");
    assert.equal(row.Description, "Оплата Kaspi Red счет");
    assert.equal(row.SourceContinuationText, "счет");
  });

  test("ignores page furniture under the Дата/Сумма columns (e.g. footnotes) without corrupting the last row", () => {
    const items = [
      ...headerItems(),
      item("30.10.26", 51.78, 230.82, 36.97),
      item("+ 4 567,89 ₸", 132.04, 230.82, 58.89),
      item("Пополнение", 238.19, 230.82, 54.44),
      item("Тестовый Получатель Б", 310.98, 230.82, 75),
      item(
        "- Сумма заблокирована. Банк ожидает подтверждения от платежной системы.",
        48.9,
        210.82,
        293.63
      )
    ];
    const result = parseKaspiGoldPages([{ pageNumber: 4, items }]);
    assert.equal(result.transactions.length, 1);
    assert.equal(result.transactions[0].Description, "Тестовый Получатель Б");
  });

  test("reuses the column positions from an earlier page when a later page has no repeated header", () => {
    const page2 = [
      ...headerItems(),
      item("28.11.26", 51.78, 206.39, 36.97),
      item("- 200,00 ₸", 147.63, 206.39, 43.3),
      item("Покупка", 257.02, 206.39, 35.62),
      item("Аппарат самообслуживания", 310.98, 206.39, 124.78)
    ];
    const page3 = [
      item("Приложение к Справке №0000000000 от 30 ноября 2026", 40, 814.57, 264.54),
      item("26.11.26", 51.78, 787.67, 36.97),
      item("- 3 210,98 ₸", 139.7, 787.67, 51.22),
      item("Перевод", 254.1, 787.67, 38.54),
      item("Тестовый Получатель В", 310.98, 787.67, 75)
    ];
    const result = parseKaspiGoldPages([
      { pageNumber: 2, items: page2 },
      { pageNumber: 3, items: page3 }
    ]);
    assert.equal(result.transactions.length, 2);
    assert.equal(result.transactions[1].SourcePage, 3);
    assert.equal(result.transactions[1].Description, "Тестовый Получатель В");
  });

  test("throws when no page has a resolvable table header (unknown format)", () => {
    const items = [item("СПРАВКА", 40, 698.9, 121.99)];
    assert.throws(() => parseKaspiGoldPages([{ pageNumber: 1, items }]), /Не найден заголовок/);
  });

  test("throws on an empty pages array", () => {
    assert.throws(() => parseKaspiGoldPages([]), /не содержит страниц/);
  });
});

// --- Full integration test against externally stored private fixtures -----

describe("kaspi-gold: full statement against the external golden dataset", { skip: PRIVATE_TEST_SKIP_REASON }, () => {
  let result;
  let golden;

  test("setup: extract PDF text and run the parser", async () => {
    assert.ok(fs.existsSync(PDF_PATH), "external statement PDF is missing");
    golden = loadPrivateGolden();
    const { createHash } = await import("node:crypto");
    const actualSha256 = createHash("sha256").update(fs.readFileSync(PDF_PATH)).digest("hex");
    assert.equal(actualSha256, getGoldenPdfHash(golden), "external PDF does not match the Golden Dataset SHA-256");

    const pages = await loadPdfPages(PDF_PATH);
    assert.equal(pages.length, 4, "expected a 4-page statement");
    result = parseKaspiGoldPages(pages);
  });

  test("produces the expected transaction count, with no warnings", () => {
    assert.equal(result.transactions.length, golden.transaction_count);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.importStatus, "Pending");
  });

  test("matches operation-type counts from the external Golden Dataset", () => {
    const counts = {};
    for (const row of result.transactions) {
      counts[row.SourceOperationType] = (counts[row.SourceOperationType] || 0) + 1;
    }
    assert.deepEqual(counts, golden.counts_by_source_operation);
  });

  test("reconciles totals and closing balance against the external Golden Dataset", () => {
    assert.equal(result.summary.credits, amountToMajor(golden.total_credit));
    assert.equal(result.summary.debits, amountToMajor(golden.total_debit));
    const openingBalance = amountToMajor(golden.opening_balance);
    const closingBalance = Math.round((openingBalance + result.summary.credits - result.summary.debits) * 100) / 100;
    assert.equal(closingBalance, amountToMajor(golden.closing_balance_statement));
  });

  test("preserves wrapped continuation text and appends it to the description", () => {
    const rowsWithContinuation = result.transactions.filter(row => String(row.SourceContinuationText ?? "").trim());
    assert.ok(rowsWithContinuation.length > 0);
    for (const row of rowsWithContinuation) {
      assert.ok(collapseSpace(row.Description).endsWith(collapseSpace(row.SourceContinuationText)));
    }
  });

  test("matches every Golden Dataset row field-for-field", () => {
    assert.equal(result.transactions.length, golden.rows.length);
    const fields = [
      "SourceRowNumber",
      "SourcePage",
      "Date",
      "Amount",
      "Currency",
      "Direction",
      "SourceOperationType",
      "SourceTransactionID",
      "ClassificationStatus"
    ];
    for (let i = 0; i < golden.rows.length; i++) {
      const g = golden.rows[i];
      const p = result.transactions[i];
      for (const f of fields) {
        assert.equal(String(p[f]), String(g[f]), `row ${g.SourceRowNumber} field ${f}`);
      }
      assert.equal(collapseSpace(p.Description), collapseSpace(g.Description), `row ${g.SourceRowNumber} Description`);
      assert.equal(
        collapseSpace(p.SourceContinuationText),
        collapseSpace(g.SourceContinuationText),
        `row ${g.SourceRowNumber} SourceContinuationText`
      );
      assert.equal(collapseSpace(p.SourceText), collapseSpace(g.SourceText), `row ${g.SourceRowNumber} SourceText`);
    }
  });

  test("never invents a SourceTransactionID", () => {
    if (golden.source_transaction_id_available === false) {
      for (const row of result.transactions) assert.equal(row.SourceTransactionID, "");
    }
  });
});
