// Totals across every account in one currency (USD by default, or CAD), and one budget per category.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.FINANCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "finance-display-ccy-"));
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
getSqlite()
  .prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2020-01-02', 'USD', 'CAD', 1.25, 'test')`)
  .run();
const { recentAudit, undoAudit } = await import("../src/lib/audit");
const { createAccount, listAccounts } = await import("../src/lib/services/accounts");
const { resolveCategory, setBudget } = await import("../src/lib/services/catalog");
const { createManualTransaction } = await import("../src/lib/services/transactions");
const { budgetStatus, netWorth, spendingByCategory } = await import("../src/lib/services/reports");

const month = new Date().toLocaleDateString("en-CA").slice(0, 7);
const date = `${month}-01`;
const cad = createAccount({ name: "TD", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 1250_00, startingDate: "2021-01-01" }, "system").id;
const usd = createAccount({ name: "Chase", type: "chequing", currency: "USD", country: "US", startingBalanceMinor: 100_00, startingDate: "2021-01-01" }, "system").id;
const food = resolveCategory("Food").id;
createManualTransaction({ accountId: cad, date, amountMinor: -125_00, description: "GROCER CA", categoryId: food }, "system");
createManualTransaction({ accountId: usd, date, amountMinor: -50_00, description: "GROCER US", categoryId: food }, "system");

test("accounts are shown in US dollars unless asked for CAD", () => {
  const td = listAccounts().find((a) => a.id === cad)!;
  assert.equal(td.balance_converted_minor, 900_00); // 1125 CAD / 1.25
});

test("net worth and spending add up every account, in either currency", () => {
  assert.equal(netWorth({ currency: "USD" }).net_worth_minor, 900_00 + 50_00);
  assert.equal(netWorth({ currency: "CAD" }).net_worth_minor, 1125_00 + 62_50);
  const spent = (ccy: "USD" | "CAD") => spendingByCategory({ currency: ccy, from: date, to: `${month}-31` }).find((r) => r.category === "Food")!.spent_minor;
  assert.equal(spent("USD"), 100_00 + 50_00);
  assert.equal(spent("CAD"), 125_00 + 62_50);
});

test("a budget shows in whichever currency the app is in", () => {
  setBudget(food, 500_00, "CAD", "system");
  const [inUsd] = budgetStatus({ month, currency: "USD" });
  assert.deepEqual(
    { budget: inUsd.budget_minor, spent: inUsd.spent_minor, set: inUsd.set_minor, setIn: inUsd.set_currency },
    { budget: 400_00, spent: 150_00, set: 500_00, setIn: "CAD" },
  );
  const [inCad] = budgetStatus({ month, currency: "CAD" });
  assert.deepEqual({ budget: inCad.budget_minor, spent: inCad.spent_minor }, { budget: 500_00, spent: 187_50 });
});

test("setting a budget in the other currency replaces it, and undo brings the old one back", () => {
  setBudget(food, 300_00, "USD", "system");
  const rows = () => getSqlite().prepare(`SELECT amount_minor, currency FROM budgets WHERE category_id = ?`).all(food);
  assert.deepEqual(rows(), [{ amount_minor: 300_00, currency: "USD" }]);
  assert.equal(budgetStatus({ month, currency: "USD" }).length, 1);
  undoAudit(recentAudit(50).find((e) => e.action === "set_budget")!.id, "ui");
  assert.deepEqual(rows(), [{ amount_minor: 500_00, currency: "CAD" }]);
});
