/**
 * Reading statement files: Excel workbooks come out as rows of text, one block per sheet.
 * Run with: npm test
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as XLSX from "xlsx";
import { detectKind, extractFile } from "../src/lib/import/extract";

function workbook(sheets: Record<string, (string | number)[][]>, bookType: XLSX.BookType = "xlsx"): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return XLSX.write(wb, { type: "buffer", bookType }) as Buffer;
}

describe("Excel statements", () => {
  test("reads one sheet as text rows, skipping blank rows", () => {
    const bytes = workbook({
      Statement: [
        ["Date", "Description", "Amount"],
        ["2026-12-01", "Coffee", -4.5],
        [],
        ["2026-12-02", "Pay", 2500],
      ],
    });
    assert.equal(detectKind("march.xlsx", bytes), "xlsx");
    const out = extractFile("march.xlsx", bytes);
    assert.equal(out.kind, "xlsx");
    assert.deepEqual(out.rows, [
      ["Date", "Description", "Amount"],
      ["2026-12-01", "Coffee", "-4.5"],
      ["2026-12-02", "Pay", "2500"],
    ]);
    assert.ok(out.numberedText?.includes("Coffee"));
  });

  test("labels each sheet when a workbook has several", () => {
    const bytes = workbook({ Chequing: [["a", 1]], Savings: [["b", 2]] });
    assert.deepEqual(extractFile("both.xlsx", bytes).rows, [
      ["# Sheet: Chequing"],
      ["a", "1"],
      ["# Sheet: Savings"],
      ["b", "2"],
    ]);
  });

  test("reads the older .xls format too", () => {
    const bytes = workbook({ Sheet1: [["x", 3]] }, "biff8");
    assert.deepEqual(extractFile("old.xls", bytes).rows, [["x", "3"]]);
  });
});
