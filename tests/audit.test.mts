// Writes and their audit entries are saved together, undo refuses when things changed since,
// and every write can be undone.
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
const { allowHistoryChange } = await import("../src/db/protect");
const { atomic, recordAudit, recentAudit, undoAudit, undoBlocker, UndoConflictError } = await import("../src/lib/audit");
const { createAccount, getAccount, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { commitImport, discardImport, getImport, importFromAgent } = await import("../src/lib/import/pipeline");
const { createManualTransaction, getTransaction, updateTransactions } = await import("../src/lib/services/transactions");
const { createCategory } = await import("../src/lib/services/catalog");

const sqlite = getSqlite();
const file = (name: string) => {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `date,description,amount\n${name}\n`);
  return p;
};
const last = (action: string) => recentAudit(200).find((e) => e.action === action)!.id;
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

describe("undo refuses when things changed since", () => {
  const acc = account("Undo checks");

  test("undoing an edit is blocked by a later edit of the same field, not of another field", () => {
    const id = createManualTransaction({ accountId: acc, date: "2025-11-01", amountMinor: -500, description: "COFFEE" }, "ui");
    updateTransactions([id], { merchant: "Coffee" }, "ui");
    const rename = last("update_transactions");
    updateTransactions([id], { notes: "with Sam" }, "ui");
    assert.equal(undoBlocker(rename), null);

    updateTransactions([id], { merchant: "Cafe" }, "ui");
    assert.match(undoBlocker(rename)!, /transaction #\d+ changed after it/);
    assert.throws(() => undoAudit(rename, "ui"), UndoConflictError);
    assert.equal(getTransaction(id)!.merchant, "Cafe");

    // Undo the later rename first, then the earlier one works.
    undoAudit(last("update_transactions"), "ui");
    undoAudit(rename, "ui");
    assert.equal(getTransaction(id)!.merchant, null);
  });

  test("undoing an import is blocked once its transactions were edited", () => {
    const { importId } = importFromAgent(acc, file("nov.csv"), statement("GROCERIES"));
    commitImport(importId, "agent", { force: true }); // the dummy file isn't a real statement
    const commit = last("commit_import");
    const tx = sqlite.prepare(`SELECT id FROM transactions WHERE import_id = ?`).get(importId) as { id: number };
    updateTransactions([tx.id], { notes: "split with Sam" }, "ui");

    assert.throws(() => undoAudit(commit, "ui"), /transactions from nov.csv changed after it/);
    assert.equal(getTransaction(tx.id)!.notes, "split with Sam");

    undoAudit(last("update_transactions"), "ui");
    undoAudit(commit, "ui");
    assert.equal(getTransaction(tx.id), undefined);
    assert.equal(getImport(importId).import.status, "staged");
  });

  test("undoing a balance is blocked once it was set again", () => {
    setBalanceSnapshot(acc, "2025-12-31", 50_00, "manual", "ui");
    const first = last("set_balance");
    setBalanceSnapshot(acc, "2025-12-31", 60_00, "manual", "ui");
    assert.throws(() => undoAudit(first, "ui"), UndoConflictError);
  });

  test("entries written before guards existed still undo", () => {
    const id = atomic(() => {
      sqlite.prepare(`INSERT INTO people (name) VALUES ('Old')`).run();
      return recordAudit({ actor: "system", action: "old", summary: "old style", undo: [] });
    });
    // Rewrite the entry in the old format (the audit log is otherwise append-only).
    allowHistoryChange(() =>
      sqlite.prepare(`UPDATE audit_log SET undo = ? WHERE id = ?`).run(JSON.stringify([{ sql: `DELETE FROM people WHERE name = 'Old'`, params: [] }]), id),
    );
    undoAudit(id, "ui");
    assert.equal((sqlite.prepare(`SELECT count(*) AS n FROM people WHERE name = 'Old'`).get() as { n: number }).n, 0);
  });
});

describe("every write can be undone", () => {
  test("creating an account, with its opening balance", () => {
    const accounts = count("accounts");
    const snapshots = count("balance_snapshots");
    createAccount({ name: "Fresh", type: "savings", currency: "CAD", country: "CA", startingBalanceMinor: 100_00 }, "ui");
    undoAudit(last("create_account"), "ui");
    assert.equal(count("accounts"), accounts);
    assert.equal(count("balance_snapshots"), snapshots);
  });

  test("but not once the account has transactions", () => {
    const id = account("Used");
    const created = last("create_account");
    createManualTransaction({ accountId: id, date: "2025-11-01", amountMinor: -100, description: "X" }, "ui");
    assert.throws(() => undoAudit(created, "ui"), /account "Used"/);
    assert.equal(getAccount(id).name, "Used");
  });

  test("discarding an import", () => {
    const acc = account("Discards");
    const { importId } = importFromAgent(acc, file("dec.csv"), statement("RENT"));
    discardImport(importId, "ui");
    undoAudit(last("discard_import"), "ui");
    assert.equal(getImport(importId).import.status, "staged");
  });

  test("creating a category, until something uses it", () => {
    const cat = createCategory({ name: "Hobbies" }, "ui");
    const created = last("create_category");
    const acc = account("Hobby card");
    const tx = createManualTransaction({ accountId: acc, date: "2025-11-01", amountMinor: -100, description: "YARN" }, "ui");
    updateTransactions([tx], { categoryId: cat }, "ui");
    assert.throws(() => undoAudit(created, "ui"), /category "Hobbies"/);
  });
});
