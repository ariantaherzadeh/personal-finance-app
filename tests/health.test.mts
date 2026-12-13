// The data check: statements still add up, past months don't move without a change to their data,
// and the data is consistent.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-health-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { allowHistoryChange } = await import("../src/db/protect");
const { createAccount, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { importFromAgent, commitImport } = await import("../src/lib/import/pipeline");
const { createManualTransaction, linkTransfer } = await import("../src/lib/services/transactions");
const { acceptHistoryChanges, dailyHealth, runHealthCheck } = await import("../src/lib/services/health");

const sqlite = getSqlite();
sqlite.prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2025-01-02', 'USD', 'CAD', 1.4, 'test')`).run();
const chq = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 1000_00, startingDate: "2025-01-31" }, "system").id;
const card = createAccount({ name: "Visa", type: "credit_card", currency: "CAD", country: "CA", startingBalanceMinor: 0, startingDate: "2025-01-31" }, "system").id;
createManualTransaction({ accountId: chq, date: "2025-02-10", amountMinor: -50_00, description: "GROCER" }, "system");

// February's chequing statement: 950 → 2950.
const file = path.join(tmp, "feb.csv");
fs.writeFileSync(file, "date,description,amount\n2025-02-10,GROCER,-50.00\n2025-02-25,PAYROLL,2000.00\n");
const { importId } = importFromAgent(chq, file, {
  statement_start: "2025-02-01",
  statement_end: "2025-02-28",
  opening_balance: 1000,
  closing_balance: 2950,
  currency: "CAD",
  transactions: [
    { date: "2025-02-10", description: "GROCER", amount: -50, balance_after: 950, source_line: 2 },
    { date: "2025-02-25", description: "PAYROLL", amount: 2000, balance_after: 2950, source_line: 3 },
  ],
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
});
// The grocer row is already in the app (added by hand): leave the duplicate out.
sqlite.prepare(`UPDATE staged_transactions SET include = 0 WHERE import_id = ? AND description = 'GROCER'`).run(importId);
commitImport(importId, "system");

const issues = (check?: string) => runHealthCheck().issues.filter((i) => !check || i.check === check);

test("clean data checks out, and past months are recorded", () => {
  assert.deepEqual(issues(), []);
  const n = (sqlite.prepare(`SELECT count(*) AS n FROM history_checkpoints`).get() as { n: number }).n;
  assert.ok(n > 10, `recorded ${n} figures`);
  assert.equal(dailyHealth().issues.length, 0); // already ran today: the latest result
});

test("a transaction added inside a statement's period is caught, and clears once corrected", () => {
  createManualTransaction({ accountId: chq, date: "2025-02-14", amountMinor: -9_99, description: "EXTRA" }, "ui");
  const found = issues("statements");
  assert.equal(found.length, 1);
  assert.match(found[0].title, /no longer adds up/);
  assert.match(found[0].detail, /off by -9\.99/);
  // Transactions can't be deleted: an offsetting entry corrects it.
  createManualTransaction({ accountId: chq, date: "2025-02-14", amountMinor: 9_99, description: "EXTRA (reversed)" }, "ui");
  assert.deepEqual(issues("statements"), []);
});

test("a statement's closing balance can't be set again, and a changed one is caught", () => {
  assert.throws(() => setBalanceSnapshot(chq, "2025-02-28", 3000_00, "manual", "ui"), /comes from a statement/);
  setBalanceSnapshot(chq, "2025-02-28", 2950_00, "manual", "ui"); // the same figure: nothing to change
  // Past the protection (only a declared database update can do this), the check still notices.
  const set = (v: number) => sqlite.prepare(`UPDATE balance_snapshots SET balance_minor = ? WHERE account_id = ? AND date = '2025-02-28'`).run(v, chq);
  allowHistoryChange(() => set(3000_00));
  assert.match(issues("statements").map((i) => i.title).join(), /differs from its statement/);
  allowHistoryChange(() => set(2950_00));
  assert.deepEqual(issues("statements"), []);
});

test("a past figure that changes while its data didn't is a regression", () => {
  // Pretend the calculation used to give a different answer for February.
  sqlite.prepare(`UPDATE history_checkpoints SET value_minor = value_minor + 100 WHERE subject = ? AND as_of = '2025-02-28'`).run(`account:${chq}`);
  const found = issues("history");
  assert.equal(found.length, 1);
  assert.match(found[0].title, /Chequing at the end of 2025-02 changed with no change to its data/);
  assert.match(found[0].detail, /\(-1\.00\)/);
  assert.equal(issues("history").length, 1); // still reported until accepted
  assert.equal(acceptHistoryChanges("ui").accepted, 1);
  assert.deepEqual(issues("history"), []);
});

test("a change to the data itself just updates the record", () => {
  createManualTransaction({ accountId: card, date: "2025-03-03", amountMinor: -20_00, description: "COFFEE" }, "ui");
  assert.deepEqual(issues("history"), []);
});

test("broken transfers and missing protection are reported", () => {
  const out = createManualTransaction({ accountId: chq, date: "2025-04-01", amountMinor: -100_00, description: "CARD PAYMENT" }, "ui");
  const inn = createManualTransaction({ accountId: card, date: "2025-04-01", amountMinor: 100_00, description: "PAYMENT" }, "ui");
  linkTransfer(out, inn, "ui");
  assert.deepEqual(issues("integrity"), []);
  sqlite.prepare(`UPDATE transactions SET transfer_id = NULL WHERE id = ?`).run(inn);
  sqlite.prepare(`DROP TRIGGER protect_audit_delete`).run();
  const titles = issues("integrity").map((i) => i.title).join(" | ");
  assert.match(titles, /1 transfer\(s\) without exactly two sides/);
  assert.match(titles, /History protection is missing/);
});
