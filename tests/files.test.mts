// Kept copies of statements and other files: readable folders, no duplicates, undo, safe serving.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-files-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { recentAudit, undoAudit } = await import("../src/lib/audit");
const { createAccount } = await import("../src/lib/services/accounts");
const { absolutePath, fileResponse, keepFile, keepFileFromPath, listStoredFiles, safeName } = await import("../src/lib/files");
const { discardImport, getImport, importFromAgent } = await import("../src/lib/import/pipeline");

const amex = createAccount({ name: "Amex: Gold/Card", type: "credit_card", currency: "CAD", country: "CA" }, "system").id;
const src = fs.mkdtempSync(path.join(os.tmpdir(), "finance-files-src-"));
const write = (name: string, body: string) => {
  const p = path.join(src, name);
  fs.writeFileSync(p, body);
  return p;
};
const parsed = (end: string) => ({
  statement_start: "2025-11-01",
  statement_end: end,
  opening_balance: null,
  closing_balance: null,
  currency: "CAD",
  transactions: [{ date: "2025-11-05", description: "COFFEE", amount: -5, balance_after: null, source_line: 2, card_last4: null, cardholder: null }],
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
});

test("staging a statement keeps it in the account's folder, named by its end date", () => {
  const file = write("amex-nov.csv", "date,description,amount\n2025-11-05,COFFEE,-5.00\n");
  const { importId } = importFromAgent(amex, file, parsed("2025-11-30"));
  const [kept] = listStoredFiles({ accountId: amex });
  assert.equal(kept.path, "statements/Amex Gold Card/2025-11-30 amex-nov.csv");
  assert.equal(fs.readFileSync(absolutePath(kept.path), "utf8"), fs.readFileSync(file, "utf8"));
  assert.equal(getImport(importId).import.file_path, absolutePath(kept.path));

  // Staging it again after discarding the first try reuses the same copy.
  discardImport(importId, "ui");
  importFromAgent(amex, file, parsed("2025-11-30"));
  assert.equal(listStoredFiles().length, 1);
});

test("other files go to Other/, the same file is kept once, a different one with the same name gets (2)", () => {
  const t4 = write("T4.pdf", "%PDF-1.4 sam");
  const first = keepFileFromPath(t4, { note: "T4 2025 Sam" }, "agent");
  assert.equal(first.path.startsWith("statements/Other/"), true);
  assert.equal(first.kind, "pdf");
  assert.equal(keepFileFromPath(t4, {}, "agent").already_kept, true);

  const other = keepFile({ fileName: "T4.pdf", bytes: Buffer.from("%PDF-1.4 alex"), periodEnd: first.path.slice(17, 27) }, "agent");
  assert.match(other.path, /T4 \(2\)\.pdf$/);
});

test("undo removes the entry but leaves the copy, and keeping it again reuses it", () => {
  const f = keepFile({ fileName: "receipt.png", bytes: Buffer.from("png-bytes"), periodEnd: "2025-10-01" }, "agent");
  undoAudit(recentAudit(5).find((e) => e.action === "keep_file")!.id, "ui");
  assert.equal(listStoredFiles().some((x) => x.id === f.id), false);
  assert.equal(fs.existsSync(absolutePath(f.path)), true);
  const again = keepFile({ fileName: "receipt.png", bytes: Buffer.from("png-bytes"), periodEnd: "2025-10-01" }, "agent");
  assert.equal(again.path, f.path);
});

test("names are made safe and paths can't leave the data folder", () => {
  assert.equal(safeName('a/b\\c:d*e?"f<g>h|'), "a b c d e f g h");
  assert.equal(safeName("..."), "file");
  assert.throws(() => absolutePath("../outside.txt"), /isn't in the data folder/);
  assert.throws(() => absolutePath("/etc/passwd"), /isn't in the data folder/);
});

test("files are served sandboxed: PDFs inline, Excel as a download", async () => {
  const pdf = keepFile({ fileName: "visa é.pdf", bytes: Buffer.from("%PDF-1.4 x") }, "agent");
  const res = fileResponse(absolutePath(pdf.path), pdf.original_name);
  assert.equal(res.headers.get("Content-Type"), "application/pdf");
  assert.match(res.headers.get("Content-Disposition")!, /^inline; filename="visa _.pdf"; filename\*=UTF-8''visa%20%C3%A9\.pdf$/);
  assert.equal(res.headers.get("Content-Security-Policy"), "sandbox");
  assert.equal(await res.text(), "%PDF-1.4 x");
  const xlsx = keepFile({ fileName: "td.xlsx", bytes: Buffer.from("PK..") }, "agent");
  assert.match(fileResponse(absolutePath(xlsx.path), "td.xlsx").headers.get("Content-Disposition")!, /^attachment;/);
  assert.equal(fileResponse(path.join(tmp, "missing.pdf"), "missing.pdf").status, 404);
});
