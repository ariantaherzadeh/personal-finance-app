import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-descriptions-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { createAccount } = await import("../src/lib/services/accounts");
const { recentAudit } = await import("../src/lib/audit");
const { createManualTransaction, getTransaction, listTransactions, updateTransactions } = await import("../src/lib/services/transactions");

const acc = createAccount({ name: "Visa", type: "credit_card", currency: "CAD", country: "CA" }, "system");
const id = createManualTransaction({ accountId: acc.id, date: "2025-05-01", amountMinor: -4599, description: "SQ *BLUE BOTTLE 0423 TORONTO ON" }, "system");

test("renaming keeps the statement text; empty brings it back", () => {
  updateTransactions([id], { merchant: "  Blue Bottle coffee with Sam " }, "ui");
  let t = getTransaction(id)!;
  assert.equal(t.merchant, "Blue Bottle coffee with Sam");
  assert.equal(t.description_raw, "SQ *BLUE BOTTLE 0423 TORONTO ON");

  updateTransactions([id], { merchant: "Coffee" }, "ui");
  assert.equal(getTransaction(id)!.merchant, "Coffee");

  updateTransactions([id], { merchant: "" }, "ui");
  t = getTransaction(id)!;
  assert.equal(t.merchant, null);
  assert.equal(t.description_raw, "SQ *BLUE BOTTLE 0423 TORONTO ON");
});

test("long notes are kept whole, searchable, and blank clears them", () => {
  const long = "Paid for the team.\n\nSplit three ways — Sam owes $15.33.\n" + "x".repeat(5000);
  updateTransactions([id], { notes: long }, "ui");
  assert.equal(getTransaction(id)!.notes, long);
  assert.equal(listTransactions({ search: "Sam owes" }).total, 1);
  assert.equal(listTransactions({ search: "BLUE BOTTLE" }).total, 1);
  updateTransactions([id], { notes: "line one\r\nline two" }, "ui");
  assert.equal(getTransaction(id)!.notes, "line one\nline two");
  updateTransactions([id], { notes: "   " }, "ui");
  assert.equal(getTransaction(id)!.notes, null);
});

test("a rename is logged with what it replaced", () => {
  updateTransactions([id], { merchant: "Before" }, "ui");
  updateTransactions([id], { merchant: "After" }, "ui");
  assert.deepEqual(JSON.parse(recentAudit(1)[0].details!).before, { [id]: { merchant: "Before" } });
  assert.equal(getTransaction(id)!.merchant, "After");
});
