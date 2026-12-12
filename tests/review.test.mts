// Import review: rules first, then Claude's suggestions, then your edits; oldest-first order;
// commit saves exactly what was reviewed, including transfer links.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-review-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { createAccount } = await import("../src/lib/services/accounts");
const { createProperty, resolveCategory } = await import("../src/lib/services/catalog");
const { createPerson } = await import("../src/lib/services/people");
const { createRule, ruleMatches } = await import("../src/lib/services/rules");
const { commitImport, getImport, importFromAgent, routeStagedRows } = await import("../src/lib/import/pipeline");
const { importContext, suggestStagedRows, transferCandidates, updateStagedRow } = await import("../src/lib/import/review");
const { createAndApplyRule, createManualTransaction, getTransaction } = await import("../src/lib/services/transactions");

const sqlite = getSqlite();
const cat = (name: string) => resolveCategory(name).id;
const [alex, sam] = [createPerson("Alex", null, "system"), createPerson("Sam", null, "system")];
let files = 0;
const stage = (accountId: number, transactions: { date: string; description: string; amount: number }[]) => {
  const file = path.join(tmp, `statement-${++files}.csv`);
  fs.writeFileSync(file, `date,description,amount\n${files}\n`);
  return importFromAgent(accountId, file, {
    statement_start: null,
    statement_end: null,
    opening_balance: null,
    closing_balance: null,
    currency: "CAD",
    transactions: transactions.map((t, i) => ({ ...t, balance_after: null, source_line: i + 2 })),
    skipped_lines: [{ line: 1, reason: "header" }],
    notes: "",
  }).importId;
};
const row = (importId: number, description: string) => getImport(importId).rows.find((r) => r.description === description)!;

const chq = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
const visa = createAccount({ name: "Visa", type: "credit_card", currency: "CAD", country: "CA" }, "system").id;
const duplex = createProperty({ name: "Duplex", currency: "CAD" }, "system");

describe("rules", () => {
  test("can match on direction and amount", () => {
    const rule = { match_type: "contains" as const, pattern: "e-transfer", direction: "out" as const, amount_min_minor: 1800_00, amount_max_minor: 1900_00 };
    assert.equal(ruleMatches(rule, "INTERAC E-TRANSFER TO LANDLORD", -1850_00), true);
    assert.equal(ruleMatches(rule, "INTERAC E-TRANSFER TO LANDLORD", 1850_00), false);
    assert.equal(ruleMatches(rule, "INTERAC E-TRANSFER TO LANDLORD", -50_00), false);
  });

  test("have to set something", () => {
    assert.throws(() => createRule({ pattern: "X" }, "ui"), /has to set something/);
  });

  test("can set the person, property and a note, also on existing transactions", () => {
    const id = createManualTransaction({ accountId: chq, date: "2025-10-01", amountMinor: -80_00, description: "ENBRIDGE GAS" }, "ui");
    const res = createAndApplyRule({ pattern: "ENBRIDGE", setPerson: "joint", setPropertyId: duplex, setNotes: "Unit 2", categoryId: cat("Utilities") }, "all", "ui");
    assert.equal(res.matched, 1);
    const t = getTransaction(id)!;
    assert.deepEqual([t.person_id, t.property_id, t.notes, t.category_id], [null, duplex, "Unit 2", cat("Utilities")]);
  });
});

describe("staging and review", () => {
  createRule({ pattern: "NETFLIX", categoryId: cat("Software & Streaming") }, "system");
  createRule({ pattern: "GYM", setPerson: sam.id }, "system");
  // A statement listed newest first.
  const imp = stage(chq, [
    { date: "2025-11-20", description: "NETFLIX", amount: -20 },
    { date: "2025-11-10", description: "COFFEE B", amount: -4 },
    { date: "2025-11-10", description: "COFFEE A", amount: -5 },
    { date: "2025-11-01", description: "GYM", amount: -50 },
    { date: "2025-11-01", description: "E-TRANSFER", amount: -300 },
  ]);

  test("rows are oldest first, same-day rows in the order they happened", () => {
    assert.deepEqual(
      getImport(imp).rows.map((r) => r.description),
      ["E-TRANSFER", "GYM", "COFFEE A", "COFFEE B", "NETFLIX"],
    );
  });

  test("rules are applied when staging, and fix those fields", () => {
    assert.equal(row(imp, "NETFLIX").suggested_category_id, cat("Software & Streaming"));
    assert.equal(row(imp, "GYM").person_id, sam.id);
    const res = suggestStagedRows(imp, [
      { stagedId: row(imp, "NETFLIX").id, categoryId: cat("Entertainment"), merchant: "Netflix", confidence: "high", reason: "streaming" },
    ]);
    assert.deepEqual(res.skipped.map((s) => s.field), ["category"]);
    assert.equal(row(imp, "NETFLIX").suggested_category_id, cat("Software & Streaming"));
    assert.equal(row(imp, "NETFLIX").merchant, "Netflix");
    assert.equal(row(imp, "NETFLIX").suggestion_reason, "streaming");
  });

  test("Claude can flag a row for your input, and your edit clears it", () => {
    suggestStagedRows(imp, [{ stagedId: row(imp, "E-TRANSFER").id, confidence: "low", reason: "To you or to someone else?", needsInput: true }]);
    assert.equal(row(imp, "E-TRANSFER").needs_input, 1);
    updateStagedRow(imp, row(imp, "E-TRANSFER").id, { categoryId: cat("Gifts") });
    assert.equal(row(imp, "E-TRANSFER").needs_input, 0);
  });

  test("your edits win over rules and Claude, through re-matching and commit", () => {
    updateStagedRow(imp, row(imp, "NETFLIX").id, { categoryId: cat("Entertainment"), personId: alex.id });
    updateStagedRow(imp, row(imp, "COFFEE A").id, { notes: "with Sam\r\nafter the gym" });
    const res = suggestStagedRows(imp, [{ stagedId: row(imp, "NETFLIX").id, categoryId: cat("Software & Streaming"), confidence: "high", reason: "x" }]);
    assert.equal(res.skipped[0].reason, "you set it in review");
    routeStagedRows(imp);
    assert.equal(row(imp, "NETFLIX").suggested_category_id, cat("Entertainment"));
    assert.equal(row(imp, "NETFLIX").person_id, alex.id);
    assert.deepEqual(importContext(imp).rows.find((r) => r.description === "NETFLIX")!.fixed, { category: "you", person: "you" });

    commitImport(imp, "ui", { force: true });
    const saved = sqlite.prepare(`SELECT description_raw, merchant, category_id, person_id, notes FROM transactions WHERE import_id = ?`).all(imp) as {
      description_raw: string;
      merchant: string | null;
      category_id: number | null;
      person_id: number | null;
      notes: string | null;
    }[];
    const by = (d: string) => saved.find((t) => t.description_raw === d)!;
    assert.deepEqual([by("NETFLIX").category_id, by("NETFLIX").merchant, by("NETFLIX").person_id], [cat("Entertainment"), "Netflix", alex.id]);
    assert.equal(by("GYM").person_id, sam.id);
    assert.equal(by("COFFEE A").notes, "with Sam\nafter the gym");
    assert.equal(by("E-TRANSFER").category_id, cat("Gifts"));
  });
});

describe("transfers", () => {
  // Paid the Visa from chequing; the card statement comes later.
  const payment = createManualTransaction(
    { accountId: chq, date: "2025-12-02", amountMinor: -500_00, description: "PAYMENT VISA", categoryId: cat("Credit Card Payment") },
    "ui",
  );
  const imp = stage(visa, [
    { date: "2025-12-04", description: "PAYMENT THANK YOU", amount: 500 },
    { date: "2025-12-05", description: "GROCERIES", amount: -500 },
  ]);

  test("the earlier one-sided payment is offered as the other side", () => {
    const c = transferCandidates(imp).get(row(imp, "PAYMENT THANK YOU").id)!;
    assert.deepEqual(c.map((x) => [x.id, x.one_sided]), [[payment, 1]]);
    assert.equal(transferCandidates(imp).get(row(imp, "GROCERIES").id), undefined, "same direction is never a match");
  });

  test("links that don't make sense are refused", () => {
    assert.throws(() => updateStagedRow(imp, row(imp, "GROCERIES").id, { linkTransactionId: payment }), /same direction/);
  });

  test("commit links both sides", () => {
    const res = suggestStagedRows(imp, [
      { stagedId: row(imp, "PAYMENT THANK YOU").id, linkTransactionId: payment, categoryId: cat("Credit Card Payment"), confidence: "high", reason: "Same amount left Chequing 2 days earlier" },
    ]);
    assert.deepEqual(res.skipped, []);
    assert.equal(commitImport(imp, "ui", { force: true }).linked, 1);
    const card = sqlite.prepare(`SELECT id, transfer_id FROM transactions WHERE import_id = ? AND amount_minor > 0`).get(imp) as { id: number; transfer_id: string };
    assert.ok(card.transfer_id);
    assert.equal(getTransaction(payment)!.transfer_id, card.transfer_id);

  });

  test("commit stops if the other side was linked elsewhere since review", () => {
    const second = createManualTransaction({ accountId: chq, date: "2026-01-02", amountMinor: -300_00, description: "PAYMENT VISA" }, "ui");
    const first = stage(visa, [{ date: "2026-01-04", description: "PAYMENT RECEIVED", amount: 300 }]);
    const other = stage(visa, [{ date: "2026-01-05", description: "PAYMENT RECEIVED", amount: 300 }]);
    updateStagedRow(first, row(first, "PAYMENT RECEIVED").id, { linkTransactionId: second });
    updateStagedRow(other, row(other, "PAYMENT RECEIVED").id, { linkTransactionId: second });
    commitImport(other, "ui", { force: true });
    assert.throws(() => commitImport(first, "ui", { force: true }), /already linked/);
  });
});
