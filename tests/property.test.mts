import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-property-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { createAccount } = await import("../src/lib/services/accounts");
const { createProperty, propertyPnL, resolveCategory } = await import("../src/lib/services/catalog");
const { createManualTransaction, listTransactions, updateTransactions } = await import("../src/lib/services/transactions");

const chq = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA" }, "system");
const add = (date: string, amount: number, description: string, category: string) =>
  createManualTransaction(
    { accountId: chq.id, date, amountMinor: Math.round(amount * 100), description, categoryId: resolveCategory(category).id },
    "system",
  );

const duplex = createProperty({ name: "Duplex", currency: "CAD" }, "system");
const rent = add("2025-03-01", 2300, "RENT", "Rental Income");
const leak = add("2025-03-05", -400, "PLUMBER", "Repairs");
const tax = add("2025-03-10", -3000, "PROPERTY TAX", "Rental Property Tax");
const roof = add("2025-04-01", -1000, "ROOFER", "Repairs");
add("2025-04-02", -50, "GROCERIES", "Groceries");

describe("properties", () => {
  test("transactions are tagged to a property, with the unit in the notes", () => {
    updateTransactions([rent, leak, tax, roof], { propertyId: duplex }, "system");
    updateTransactions([leak], { notes: "Unit 2" }, "system");
    const rows = listTransactions({ propertyId: duplex }).rows;
    assert.equal(rows.length, 4);
    assert.equal(rows.find((r) => r.id === leak)!.property_name, "Duplex");
    assert.equal(rows.find((r) => r.id === leak)!.notes, "Unit 2");
    updateTransactions([roof], { propertyId: null }, "system");
    assert.equal(listTransactions({ propertyId: duplex }).total, 3);
    updateTransactions([roof], { propertyId: duplex }, "system");
  });

  test("P&L totals tagged income and expenses by category", () => {
    const [p] = propertyPnL({ propertyId: duplex });
    assert.equal(p.income_minor, 230000);
    assert.equal(p.expense_minor, -440000);
    assert.equal(p.net_minor, -210000);
    assert.equal(p.tx_count, 4);
    assert.deepEqual(
      p.categories.map((c) => [c.category, c.tx_count]),
      [["Rental Income", 1], ["Rental Property Tax", 1], ["Repairs", 2]],
    );
  });

  test("date range limits the P&L", () => {
    const [p] = propertyPnL({ propertyId: duplex, from: "2025-04-01", to: "2025-04-30" });
    assert.equal(p.tx_count, 1);
    assert.equal(p.net_minor, -100000);
  });
});
