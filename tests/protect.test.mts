// History protection (SQLite triggers) and database updates that check they did only what they declare.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import Database from "better-sqlite3";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-protect-"));
const ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = ROOT;
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { installProtections, missingProtections, PROTECTION_TRIGGERS } = await import("../src/db/protect");
const { recentAudit, undoAudit } = await import("../src/lib/audit");
const { createAccount } = await import("../src/lib/services/accounts");
const { createManualTransaction, updateTransactions } = await import("../src/lib/services/transactions");

const sqlite = getSqlite();
const acc = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 100_00, startingDate: "2025-01-01" }, "system").id;
const id = createManualTransaction({ accountId: acc, date: "2025-02-01", amountMinor: -12_34, description: "GROCER" }, "system");
const amount = () => (sqlite.prepare(`SELECT amount_minor FROM transactions WHERE id = ?`).get(id) as { amount_minor: number }).amount_minor;

describe("history is protected", () => {
  test("a transaction's amount, date, account and statement text can't be changed", () => {
    for (const set of ["amount_minor = 1", "date = '2025-03-01'", "description_raw = 'X'", "currency = 'USD'"]) {
      assert.throws(() => sqlite.prepare(`UPDATE transactions SET ${set} WHERE id = ?`).run(id), /history is protected/);
    }
    assert.equal(amount(), -12_34);
    sqlite.prepare(`UPDATE transactions SET amount_minor = amount_minor WHERE id = ?`).run(id); // same value: fine
  });

  test("category, description, notes and person stay editable", () => {
    updateTransactions([id], { notes: "weekly shop", merchant: "Grocer" }, "ui");
    assert.equal((sqlite.prepare(`SELECT notes FROM transactions WHERE id = ?`).get(id) as { notes: string }).notes, "weekly shop");
  });

  test("transactions and balances are only removed by undo", () => {
    assert.throws(() => sqlite.prepare(`DELETE FROM transactions WHERE id = ?`).run(id), /history is protected/);
    assert.throws(() => sqlite.prepare(`DELETE FROM balance_snapshots`).run(), /history is protected/);
    const extra = createManualTransaction({ accountId: acc, date: "2025-02-02", amountMinor: -1_00, description: "OOPS" }, "ui");
    undoAudit(recentAudit(5).find((a) => a.action === "create_transaction")!.id, "ui");
    assert.equal(sqlite.prepare(`SELECT 1 FROM transactions WHERE id = ?`).get(extra), undefined);
  });

  test("the audit log is append-only", () => {
    assert.throws(() => sqlite.prepare(`DELETE FROM audit_log`).run(), /can't be deleted/);
    assert.throws(() => sqlite.prepare(`UPDATE audit_log SET summary = 'x'`).run(), /can't be edited/);
    assert.ok(recentAudit(10).some((a) => a.undone)); // undo still marks entries undone
  });

  test("missing protections are found and put back", () => {
    sqlite.prepare(`DROP TRIGGER protect_transaction_delete`).run();
    assert.deepEqual(missingProtections(sqlite), ["protect_transaction_delete"]);
    installProtections(sqlite);
    assert.deepEqual(missingProtections(sqlite), []);
    assert.equal(PROTECTION_TRIGGERS.length, 5);
  });
});

/** Opens the database in a fresh process whose code has one extra migration; returns its error, if any. */
function openWithMigration(sql: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "finance-root-"));
  fs.cpSync(path.join(ROOT, "drizzle"), path.join(root, "drizzle"), { recursive: true });
  const journalPath = path.join(root, "drizzle", "meta", "_journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  const last = journal.entries.at(-1);
  const tag = `${String(last.idx + 1).padStart(4, "0")}_test_update`;
  journal.entries.push({ ...last, idx: last.idx + 1, when: Date.now() + 60_000 + Math.floor(Math.random() * 1000), tag });
  fs.writeFileSync(journalPath, JSON.stringify(journal));
  fs.writeFileSync(path.join(root, "drizzle", `${tag}.sql`), sql);
  const script = `const m = await import(${JSON.stringify(path.join(ROOT, "src/db/client.ts"))}); (m.getSqlite ?? m.default.getSqlite)(); console.log("opened");`;
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: ROOT,
    env: { ...process.env, FINANCE_ROOT: root, FINANCE_DATA_DIR: tmp },
    encoding: "utf8",
  });
  return r.status === 0 ? "" : r.stderr;
}

describe("database updates check themselves", () => {
  // This process's connection must let go of the file while other processes update it.
  const release = () => {
    const g = globalThis as { __financeDb?: { sqlite: Database.Database } };
    g.__financeDb?.sqlite.close();
    delete g.__financeDb;
  };
  const peek = () => {
    const db = new Database(path.join(tmp, "finance.db"), { readonly: true });
    const row = db.prepare(`SELECT amount_minor, notes FROM transactions WHERE id = ?`).get(id) as { amount_minor: number; notes: string };
    db.close();
    return row;
  };

  test("an update that quietly changes data is rejected and the database restored", () => {
    release();
    const err = openWithMigration(`UPDATE transactions SET notes = 'rewritten';`);
    assert.match(err, /was rejected: it changed existing data without declaring it/);
    assert.match(err, /restored from/);
    assert.equal(peek().notes, "weekly shop");
  });

  test("an update that rewrites amounts fails on the protection and changes nothing", () => {
    const err = openWithMigration(`UPDATE transactions SET amount_minor = 0;`);
    assert.match(err, /history is protected/);
    assert.equal(peek().amount_minor, -12_34);
  });

  test("an update that declares its data change is applied", () => {
    const err = openWithMigration(`-- finance:changes-data test: clear notes\nUPDATE transactions SET notes = NULL;`);
    assert.equal(err, "");
    assert.equal(peek().notes, null);
  });

  test("a purely additive update passes", () => {
    assert.equal(openWithMigration(`CREATE TABLE test_extra (id integer PRIMARY KEY);`), "");
  });
});
