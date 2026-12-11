// Regression tests for the bugs found in the December 2026 review.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-fixes-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { createAccount, listAccounts, setAccountArchived, setBalanceSnapshot, daysAgo } = await import("../src/lib/services/accounts");
const { commitImport, getImport, importFromAgent } = await import("../src/lib/import/pipeline");
const { createManualTransaction, linkTransfer, listTransactions, unlinkTransfer } = await import("../src/lib/services/transactions");
const { recentAudit, undoAudit } = await import("../src/lib/audit");
const { netWorth, netWorthHistory } = await import("../src/lib/services/reports");

const fixture = (f: string) => path.join(import.meta.dirname, "fixtures", f);
const account = (name: string, type: "chequing" | "savings" | "vehicle" = "chequing") =>
  createAccount({ name, type, currency: "CAD", country: "CA" }, "system").id;

const nov = {
  statement_start: "2025-11-01",
  statement_end: "2025-11-30",
  opening_balance: 1000,
  closing_balance: 2254.94,
  currency: "CAD",
  transactions: [
    { date: "2025-11-03", description: "PAYROLL ACME CORP", amount: 2500, balance_after: 3500, source_line: 3 },
    { date: "2025-11-05", description: "LOBLAWS #123 TORONTO", amount: -1234.56, balance_after: 2265.44, source_line: 4 },
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 5 },
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 6 },
  ],
  skipped_lines: [
    { line: 1, reason: "header" },
    { line: 2, reason: "opening balance row" },
  ],
  notes: "",
};
const novDec = {
  statement_start: null,
  statement_end: null,
  opening_balance: null,
  closing_balance: null,
  currency: "CAD",
  transactions: [
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 2 },
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 3 },
    { date: "2025-12-01", description: "RENT PAYMENT", amount: -1800, balance_after: 454.94, source_line: 4 },
  ],
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
};

describe("transfer links", () => {
  const a = account("A");
  const b = account("B", "savings");
  const c = account("C", "savings");
  const out = createManualTransaction({ accountId: a, date: "2025-01-02", amountMinor: -10000, description: "XFER OUT" }, "system");
  const in1 = createManualTransaction({ accountId: b, date: "2025-01-02", amountMinor: 10000, description: "XFER IN" }, "system");
  const in2 = createManualTransaction({ accountId: c, date: "2025-01-02", amountMinor: 10000, description: "DEPOSIT" }, "system");
  const out2 = createManualTransaction({ accountId: a, date: "2025-01-03", amountMinor: -500, description: "FEE" }, "system");

  test("a transaction already in a transfer can't be linked again until it's unlinked", () => {
    linkTransfer(out, in1, "system");
    assert.throws(() => linkTransfer(out, in2, "system"), new RegExp(`#${out} is already linked to #${in1}`));
    // Nothing changed: the first pair is intact, the other deposit is untouched.
    const legs = getSqlite().prepare(`SELECT id, transfer_id FROM transactions WHERE id IN (?, ?, ?)`).all(out, in1, in2) as {
      id: number;
      transfer_id: string | null;
    }[];
    assert.equal(legs.find((l) => l.id === out)!.transfer_id, legs.find((l) => l.id === in1)!.transfer_id);
    assert.equal(legs.find((l) => l.id === in2)!.transfer_id, null);
    unlinkTransfer(out, "system");
    linkTransfer(out, in2, "system");
  });

  test("both sides must be in different accounts and go in opposite directions", () => {
    const in3 = createManualTransaction({ accountId: a, date: "2025-01-03", amountMinor: 500, description: "REFUND" }, "system");
    assert.throws(() => linkTransfer(out2, in3, "system"), /different accounts/);
    assert.throws(() => linkTransfer(in1, out2, "system"), /money out/);
  });
});

describe("undoing an import", () => {
  test("also puts the account's earlier balance back", () => {
    const chq = account("Chequing");
    setBalanceSnapshot(chq, "2025-10-31", 100000, "opening", "system");
    const balance = () => listAccounts({ date: "2025-12-31" }).find((x) => x.id === chq)!.balance_minor;
    const { importId } = importFromAgent(chq, fixture("chequing-nov.csv"), nov);
    commitImport(importId, "system");
    assert.equal(balance(), 225494);
    undoAudit(recentAudit(5).find((e) => e.action === "commit_import")!.id, "ui");
    assert.equal(listTransactions({ accountId: chq }).total, 0);
    assert.equal(balance(), 100000);
    assert.equal(getImport(importId).import.status, "staged");
    // Committing again after the undo works and restores the statement balance.
    commitImport(importId, "system");
    assert.equal(balance(), 225494);
  });

  test("restores a balance it replaced on the same date", () => {
    const chq = account("Chequing B");
    setBalanceSnapshot(chq, "2025-11-30", 50000, "manual", "system");
    const { importId } = importFromAgent(chq, fixture("chequing-nov.csv"), nov);
    commitImport(importId, "system");
    undoAudit(recentAudit(5).find((e) => e.action === "commit_import")!.id, "ui");
    const snap = getSqlite().prepare(`SELECT balance_minor, source FROM balance_snapshots WHERE account_id = ? AND date = '2025-11-30'`).get(chq);
    assert.deepEqual({ ...(snap as object) }, { balance_minor: 50000, source: "manual" });
  });
});

describe("overlapping statements staged together", () => {
  test("rows saved by the first commit are caught when the second one commits", () => {
    const chq = account("Chequing C");
    const first = importFromAgent(chq, fixture("chequing-nov.csv"), nov);
    const second = importFromAgent(chq, fixture("chequing-nov-dec.csv"), novDec);
    assert.equal(second.duplicates, 0); // nothing saved yet when it was staged
    commitImport(first.importId, "system");
    assert.throws(() => commitImport(second.importId, "system"), /2 row\(s\) .* are now duplicates/);
    // Nothing from the second import was saved, and the duplicates are now excluded.
    assert.equal(listTransactions({ accountId: chq }).total, 4);
    const rows = getImport(second.importId).rows;
    assert.deepEqual(rows.map((r) => [r.description, r.is_duplicate, r.include]), [
      ["STARBUCKS 4471", 1, 0],
      ["STARBUCKS 4471", 1, 0],
      ["RENT PAYMENT", 0, 1],
    ]);
    assert.equal(commitImport(second.importId, "system").committed, 1);
    assert.equal(listTransactions({ accountId: chq, search: "STARBUCKS" }).total, 2);
  });
});

describe("archived accounts", () => {
  test("still count in past net worth", () => {
    const car = account("Car", "vehicle");
    setBalanceSnapshot(car, daysAgo(200), 2000000, "manual", "system");
    setBalanceSnapshot(car, daysAgo(10), 0, "manual", "system"); // sold
    const sixMonthsAgo = () => netWorthHistory({ currency: "CAD", months: 12 })[6].net_worth_minor;
    const before = sixMonthsAgo();
    setAccountArchived(car, true, "ui");
    assert.equal(sixMonthsAgo(), before);
  });

  test("count in today's net worth only while they still have a balance", () => {
    const old = account("Old savings", "savings");
    setBalanceSnapshot(old, daysAgo(30), 12345, "manual", "system");
    setAccountArchived(old, true, "ui");
    const nw = netWorth({ currency: "CAD" });
    assert.ok(nw.accounts.some((a) => a.id === old));
    setBalanceSnapshot(old, daysAgo(1), 0, "manual", "system");
    assert.ok(!netWorth({ currency: "CAD" }).accounts.some((a) => a.id === old));
  });
});
