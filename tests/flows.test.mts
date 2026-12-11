// Every report counts income, spending and transfers the same way (src/lib/services/flows.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.FINANCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "finance-flows-"));
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { createAccount } = await import("../src/lib/services/accounts");
const { createGroup, createProperty, propertyPnL, resolveCategory, setBudget } = await import("../src/lib/services/catalog");
const { addToGroup, createManualTransaction, linkTransfer, updateTransactions } = await import("../src/lib/services/transactions");
const { budgetStatus, cashflowByMonth, groupTotals, spendingByCategory } = await import("../src/lib/services/reports");

const chq = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
const sav = createAccount({ name: "Savings", type: "savings", currency: "CAD", country: "CA" }, "system").id;
const property = createProperty({ name: "Duplex", currency: "CAD" }, "system");
const trip = createGroup({ name: "Montreal" }, "system");
const month = new Date().toLocaleDateString("en-CA").slice(0, 7);
const date = `${month}-02`;

const tx = (amount: number, description: string, category: string | null, accountId = chq) =>
  createManualTransaction(
    { accountId, date, amountMinor: amount * 100, description, categoryId: category ? resolveCategory(category).id : null },
    "system",
  );

const ids = [
  tx(-100, "GROCERIES", "Food"),
  tx(20, "GROCERY REFUND", "Food"), // refund: lowers spending
  tx(-30, "MYSTERY SHOP", null), // uncategorized out: spending
  tx(1000, "PAYROLL", "Salary"),
  tx(5, "MYSTERY DEPOSIT", null), // uncategorized in: income
  tx(-500, "CARD PAYMENT", "Credit Card Payment"), // transfer category, other side not imported
];
const out = tx(-200, "TO SAVINGS", null);
const inn = tx(200, "FROM CHEQUING", null, sav);
linkTransfer(out, inn, "system");
addToGroup(trip, [...ids, out], "system");
updateTransactions([...ids, out], { propertyId: property }, "system");
setBudget(resolveCategory("Food").id, 500_00, "CAD", "system");

test("monthly cashflow", () => {
  const row = cashflowByMonth({ currency: "CAD", months: 1 }).find((r) => r.month === month)!;
  assert.equal(row.income_minor, 1005_00);
  assert.equal(row.expense_minor, -110_00);
});

test("spending by category", () => {
  const rows = Object.fromEntries(spendingByCategory({ currency: "CAD", from: `${month}-01`, to: `${month}-31` }).map((r) => [r.category, r.spent_minor]));
  assert.deepEqual(rows, { Food: 80_00, Uncategorized: 30_00 });
});

test("budgets", () => {
  assert.equal(budgetStatus({ month, currency: "CAD" })[0].spent_minor, 80_00);
});

test("trip cost leaves out transfers and nets out income", () => {
  const g = groupTotals({ currency: "CAD", groupIds: [trip] })[0];
  assert.equal(g.net_cost_minor, 110_00 - 1005_00);
  assert.equal(g.tx_count, 5);
});

test("property P&L uses the same definition", () => {
  const p = propertyPnL({ propertyId: property })[0];
  assert.equal(p.income_minor, 1005_00);
  assert.equal(p.expense_minor, -110_00);
});
