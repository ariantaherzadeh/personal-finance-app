// Writes and their change-history entries are saved together; there is no undo, and entries
// keep what a change replaced so a mistake can be fixed by a new change.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-audit-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { atomic, recordAudit, recentAudit } = await import("../src/lib/audit");
const { createAccount, setBalanceSnapshot, updateAccount } = await import("../src/lib/services/accounts");
const { commitImport, importFromAgent } = await import("../src/lib/import/pipeline");
const { createManualTransaction, getTransaction, linkTransfer, unlinkTransfer, updateTransactions } = await import("../src/lib/services/transactions");

const sqlite = getSqlite();
const file = (name: string) => {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `date,description,amount\n${name}\n`);
  return p;
};
const details = (action: string) => JSON.parse(recentAudit(200).find((e) => e.action === action)!.details!);
const count = (table: string) => (sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const account = (name: string) => createAccount({ name, type: "chequing", currency: "CAD", country: "CA" }, "system").id;

const statement = (description: string) => ({
  statement_start: "2025-11-01",
  statement_end: "2025-11-30",
  opening_balance: 100,
  closing_balance: 90,
  currency: "CAD",
  transactions: [{ date: "2025-11-05", description, amount: -10, balance_after: 90, source_line: 2 }],
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
});

describe("atomic writes", () => {
  test("an audit entry can't be written outside the change's transaction", () => {
    assert.throws(() => recordAudit({ actor: "system", action: "x", summary: "x" }), /inside the change's transaction/);
  });

  test("if the audit entry fails, the change is rolled back too", () => {
    const before = count("people");
    assert.throws(() =>
      atomic(() => {
        sqlite.prepare(`INSERT INTO people (name) VALUES ('Ghost')`).run();
        throw new Error("audit failed");
      }),
    );
    assert.equal(count("people"), before);
  });
});

describe("no undo: mistakes are fixed forward", () => {
  const acc = account("Forward fixes");

  test("an edit is logged with the values it replaced, and correcting it is another logged change", () => {
    const id = createManualTransaction({ accountId: acc, date: "2025-11-01", amountMinor: -500, description: "COFFEE" }, "ui");
    updateTransactions([id], { merchant: "Coffee", notes: "with Sam" }, "ui");
    updateTransactions([id], { merchant: "Cafe" }, "agent");
    assert.deepEqual(details("update_transactions").before, { [id]: { merchant: "Coffee" } });
    updateTransactions([id], { merchant: "Coffee" }, "ui"); // the fix
    assert.equal(getTransaction(id)!.merchant, "Coffee");
    assert.deepEqual(
      recentAudit(3).map((e) => e.actor),
      ["ui", "agent", "ui"],
    );
  });

  test("a committed import stays: its transactions can't be removed", () => {
    const { importId } = importFromAgent(acc, file("nov.csv"), statement("GROCERIES"));
    commitImport(importId, "agent", { force: true }); // the dummy file isn't a real statement
    assert.equal(details("commit_import").importId, importId);
    assert.throws(() => sqlite.prepare(`DELETE FROM transactions WHERE import_id = ?`).run(importId), /history is protected/);
  });

  test("setting a balance again logs the one it replaced", () => {
    setBalanceSnapshot(acc, "2025-12-31", 50_00, "manual", "ui");
    setBalanceSnapshot(acc, "2025-12-31", 60_00, "manual", "ui");
    assert.deepEqual(details("set_balance").previous, { balance_minor: 50_00, source: "manual", import_id: null });
  });

  test("account edits log what they replaced", () => {
    updateAccount(acc, { name: "Renamed" }, "ui");
    assert.deepEqual(details("update_account").before, { name: "Forward fixes" });
  });

  test("a transfer link can still be undone by unlinking it, which is logged too", () => {
    const other = account("Savings");
    const out = createManualTransaction({ accountId: acc, date: "2025-11-10", amountMinor: -100_00, description: "TO SAVINGS" }, "ui");
    const inn = createManualTransaction({ accountId: other, date: "2025-11-10", amountMinor: 100_00, description: "FROM CHEQUING" }, "ui");
    linkTransfer(out, inn, "agent");
    unlinkTransfer(out, "ui");
    assert.equal(getTransaction(out)!.transfer_id, null);
    assert.equal(getTransaction(inn)!.transfer_id, null);
    assert.deepEqual(details("unlink_transfer").ids.sort(), [out, inn].sort());
  });

  test("the change history has no undo column in use and can't be rewritten", () => {
    assert.throws(() => sqlite.prepare(`UPDATE audit_log SET summary = 'x'`).run(), /can't be edited/);
    assert.equal((sqlite.prepare(`SELECT count(*) AS n FROM audit_log WHERE undo IS NOT NULL`).get() as { n: number }).n, 0);
  });
});
