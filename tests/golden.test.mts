// Snapshot of the numbers: every report on one fixed, fictional household, compared with
// tests/golden/reports.json. Any change to how net worth, balances, spending, budgets, trips or
// rental results are calculated fails here. If the change is intended, regenerate the file with
//   npm run test:golden
// and commit it in the same pull request, where the diff shows exactly which numbers moved.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-golden-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const GOLDEN = path.join(import.meta.dirname, "golden", "reports.json");

const { getSqlite } = await import("../src/db/client");
const { addCard, createAccount, listAccounts, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { importFromAgent, commitImport } = await import("../src/lib/import/pipeline");
const tx = await import("../src/lib/services/transactions");
const catalog = await import("../src/lib/services/catalog");
const reports = await import("../src/lib/services/reports");
const { createPerson } = await import("../src/lib/services/people");

// Fixed USD/CAD rates, one per month (the rate on or before a date applies).
const rates: [string, number][] = [
  ["2025-01-02", 1.4389], ["2025-02-03", 1.4471], ["2025-03-03", 1.4425], ["2025-04-01", 1.4311],
  ["2025-05-01", 1.3862], ["2025-06-02", 1.3712], ["2025-07-02", 1.3608], ["2025-08-01", 1.3851],
];
const fx = getSqlite().prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, 'USD', 'CAD', ?, 'test')`);
for (const [d, r] of rates) fx.run(d, r);

// The household: Alex, Sam, and joint.
const alex = createPerson("Alex", null, "system").id;
const sam = createPerson("Sam", null, "system").id;
const cat = (name: string) => catalog.resolveCategory(name).id;

const chequing = createAccount({ name: "TD Chequing", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 1000_00, startingDate: "2024-12-31" }, "system").id;
const amex = createAccount({ name: "Amex", type: "credit_card", currency: "CAD", country: "CA", ownerPersonId: alex, startingBalanceMinor: -450_00, startingDate: "2024-12-31" }, "system").id;
addCard(amex, "4821", alex, "system");
addCard(amex, "7350", sam, "system");
const chase = createAccount({ name: "Chase", type: "chequing", currency: "USD", country: "US", ownerPersonId: sam, startingBalanceMinor: 3000_00, startingDate: "2024-12-31" }, "system").id;
const house = createAccount({ name: "Duplex", type: "property", currency: "CAD", country: "CA", startingBalanceMinor: 1_250_000_00, startingDate: "2024-12-31" }, "system").id;
const mortgage = createAccount({ name: "Mortgage", type: "mortgage", currency: "CAD", country: "CA", startingBalanceMinor: -780_000_00, startingDate: "2024-12-31" }, "system").id;
const archived = createAccount({ name: "Old savings", type: "savings", currency: "USD", country: "US", startingBalanceMinor: 500_00, startingDate: "2024-12-31" }, "system").id;

const add = (accountId: number, date: string, amount: number, description: string, category?: string, extra: { personId?: number | null; cardLast4?: string } = {}) =>
  tx.createManualTransaction({ accountId, date, amountMinor: Math.round(amount * 100), description, categoryId: category ? cat(category) : null, ...extra }, "system");

// Six months of ordinary life.
for (const m of ["01", "02", "03", "04", "05", "06"]) {
  add(chase, `2025-${m}-01`, 5200, "ACME PAYROLL", "Salary");
  add(chase, `2025-${m}-03`, -2400, "RENT BROOKLYN", "Rent");
  add(chase, `2025-${m}-11`, -11.99, "SPOTIFY USA", "Software & Streaming");
  add(amex, `2025-${m}-04`, -16.99, "NETFLIX.COM", "Software & Streaming");
  add(amex, `2025-${m}-09`, -(80 + Number(m) * 7.13), "LOBLAWS #123", "Groceries", { cardLast4: "7350" });
  add(amex, `2025-${m}-20`, -(23.4 + Number(m)), "UBER EATS", "Restaurants", { cardLast4: "4821" });
  add(mortgage, `2025-${m}-01`, 1350, "MORTGAGE PRINCIPAL", "Loan Payment");
  add(chequing, `2025-${m}-01`, 2300, "E-TRANSFER RENT UPPER UNIT", "Rental Income");
}
add(amex, "2025-03-15", 40, "LOBLAWS REFUND", "Groceries"); // a refund reduces spending
add(chase, "2025-04-18", -64.2, "PHARMACY", undefined); // uncategorized spending
add(chase, "2025-05-22", 12.5, "INTEREST", undefined); // uncategorized income

// A card payment linked as a transfer: neither income nor spending.
const payOut = add(chequing, "2025-02-28", -450, "AMEX BILL PAYMENT");
const payIn = add(amex, "2025-02-28", 450, "PAYMENT RECEIVED");
tx.linkTransfer(payOut, payIn, "system");
// A one-sided transfer (category of kind transfer).
add(chequing, "2025-04-30", -300, "TRANSFER TO SAVINGS ELSEWHERE", "Internal Transfer");

// A trip paid in both currencies.
const trip = catalog.createGroup({ name: "New York", kind: "trip", startDate: "2025-03-12", endDate: "2025-03-16" }, "system");
tx.addToGroup(trip, [
  add(amex, "2025-03-02", -612.4, "AIR CANADA", "Flights"),
  add(chase, "2025-03-13", -820, "HOTEL WILLIAMSBURG", "Lodging"),
  add(chase, "2025-03-14", -96.3, "CARBONE", "Restaurants"),
], "system");

// The rental property, with its income and expenses tagged.
const duplex = catalog.createProperty({ name: "Maple Street duplex", currency: "CAD" }, "system");
const repair = add(chequing, "2025-03-05", -380, "HOME DEPOT", "Repairs");
const ptax = add(chequing, "2025-04-02", -1650, "CITY PROPERTY TAX", "Rental Property Tax");
const rentIds = (tx.listTransactions({ accountId: chequing, limit: 100 }).rows as { id: number; description_raw: string }[])
  .filter((r) => r.description_raw.startsWith("E-TRANSFER RENT"))
  .map((r) => r.id);
tx.updateTransactions([...rentIds, repair, ptax], { propertyId: duplex }, "system");

// A committed statement import (chequing, July), which also records the statement's balances.
const statement = path.join(tmp, "chequing-jul.csv");
fs.writeFileSync(statement, "date,description,amount\n2025-07-03,PAYROLL ACME,2500.00\n2025-07-05,LOBLAWS,-123.45\n");
const july = [
  { date: "2025-07-03", description: "PAYROLL ACME", amount: 2500, source_line: 2 },
  { date: "2025-07-05", description: "LOBLAWS", amount: -123.45, source_line: 3 },
];
const opening = 1000 + 6 * 2300 - 450 - 300 - 380 - 1650;
const { importId } = importFromAgent(chequing, statement, {
  statement_start: "2025-07-01",
  statement_end: "2025-07-31",
  opening_balance: opening,
  closing_balance: opening + 2500 - 123.45,
  currency: "CAD",
  transactions: july.map((r, i) => ({ ...r, balance_after: opening + july.slice(0, i + 1).reduce((s, x) => s + x.amount, 0) })),
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
});
commitImport(importId, "system");

// A home valuation entered by hand, and an archived account that still has a balance.
setBalanceSnapshot(house, "2025-06-30", 1_300_000_00, "manual", "system");
getSqlite().prepare(`UPDATE accounts SET archived = 1 WHERE id = ?`).run(archived);

catalog.setBudget(cat("Groceries"), 300_00, "CAD", "system");
catalog.setBudget(cat("Restaurants"), 100_00, "USD", "system");
catalog.setBudget(cat("Rent"), 2400_00, "USD", "system");

const without = (row: object, key: string) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== key));

/** Every report, on fixed dates, in both currencies. Only stable fields: no ids or timestamps. */
function snapshot() {
  const out: Record<string, unknown> = {};
  for (const ccy of ["USD", "CAD"] as const) {
    for (const date of ["2025-01-31", "2025-02-28", "2025-03-14", "2025-03-31", "2025-06-30", "2025-07-31"]) {
      const nw = reports.netWorth({ currency: ccy, date });
      out[`net_worth ${ccy} ${date}`] = {
        assets: nw.assets_minor,
        liabilities: nw.liabilities_minor,
        net_worth: nw.net_worth_minor,
        accounts: nw.accounts.map((a) => [a.name, a.balance_minor, a.currency, a.balance_converted_minor]),
      };
    }
    for (const person of [undefined, alex, sam, "joint"] as const) {
      out[`spending ${ccy} H1 ${person ?? "everyone"}`] = reports
        .spendingByCategory({ currency: ccy, from: "2025-01-01", to: "2025-06-30", person })
        .map((r) => ({ ...r }));
    }
    for (const month of ["2025-03", "2025-06"]) {
      out[`budgets ${ccy} ${month}`] = reports.budgetStatus({ month, currency: ccy }).map((r) => without(r, "category_id"));
    }
    out[`groups ${ccy}`] = reports.groupTotals({ currency: ccy }).map((g) => without(g, "id"));
  }
  out["accounts 2025-06-30"] = listAccounts({ date: "2025-06-30", includeArchived: true }).map((a) => [a.name, a.balance_minor, a.balance_converted_minor]);
  out["running balance chequing Q1"] = reports.runningBalance(chequing, "2025-01-01", "2025-03-31");
  out["property 2025"] = catalog.propertyPnL({ from: "2025-01-01", to: "2025-12-31" });
  return JSON.parse(JSON.stringify(out));
}

test("every report matches the recorded numbers", () => {
  const now = snapshot();
  if (process.env.UPDATE_GOLDEN) {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + "\n");
    return;
  }
  assert.ok(fs.existsSync(GOLDEN), "tests/golden/reports.json is missing: run npm run test:golden");
  const recorded = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
  for (const key of new Set([...Object.keys(recorded), ...Object.keys(now)])) {
    assert.deepEqual(now[key], recorded[key], `"${key}" changed. If that's intended, run npm run test:golden and commit the file.`);
  }
});
