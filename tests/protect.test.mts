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

  test("transactions and balances can't be deleted", () => {
    assert.throws(() => sqlite.prepare(`DELETE FROM transactions WHERE id = ?`).run(id), /history is protected/);
    assert.throws(() => sqlite.prepare(`DELETE FROM balance_snapshots`).run(), /history is protected/);
  });

  test("the audit log is append-only", () => {
    assert.throws(() => sqlite.prepare(`DELETE FROM audit_log`).run(), /can't be deleted/);
    assert.throws(() => sqlite.prepare(`UPDATE audit_log SET summary = 'x'`).run(), /can't be edited/);
    assert.throws(() => sqlite.prepare(`UPDATE audit_log SET undone = 1`).run(), /can't be edited/);
  });

  test("missing protections are found and put back", () => {
    sqlite.prepare(`DROP TRIGGER protect_transaction_delete`).run();
    assert.deepEqual(missingProtections(sqlite), ["protect_transaction_delete"]);
    installProtections(sqlite);
    assert.deepEqual(missingProtections(sqlite), []);
    assert.ok(PROTECTION_TRIGGERS.length > 20);
  });
});

describe("facts beyond transactions are protected too", () => {
  const refused = (sql: string, ...params: unknown[]) => assert.throws(() => sqlite.prepare(sql).run(...params), /history is protected/);

  test("ids and created_at never change", () => {
    refused(`UPDATE transactions SET created_at = '2000-01-01' WHERE id = ?`, id);
    refused(`UPDATE accounts SET id = 999 WHERE id = ?`, acc);
    refused(`UPDATE accounts SET created_at = '2000-01-01' WHERE id = ?`, acc);
  });

  test("an account's type and currency never change, its name does", () => {
    refused(`UPDATE accounts SET currency = 'USD' WHERE id = ?`, acc);
    refused(`UPDATE accounts SET type = 'savings' WHERE id = ?`, acc);
    sqlite.prepare(`UPDATE accounts SET name = 'Main chequing' WHERE id = ?`).run(acc);
  });

  test("a statement's balance never changes; a hand-entered one can be set again", () => {
    sqlite.prepare(`INSERT INTO balance_snapshots (account_id, date, balance_minor, source) VALUES (?, '2025-03-31', 500_00, 'statement')`).run(acc);
    refused(`UPDATE balance_snapshots SET balance_minor = 1 WHERE account_id = ? AND date = '2025-03-31'`, acc);
    refused(`UPDATE balance_snapshots SET source = 'manual' WHERE account_id = ? AND date = '2025-03-31'`, acc);
    sqlite.prepare(`INSERT INTO balance_snapshots (account_id, date, balance_minor, source) VALUES (?, '2025-04-30', 1_00, 'manual')`).run(acc);
    sqlite.prepare(`UPDATE balance_snapshots SET balance_minor = 2_00 WHERE account_id = ? AND date = '2025-04-30'`).run(acc);
    refused(`UPDATE balance_snapshots SET date = '2025-05-01' WHERE account_id = ? AND date = '2025-04-30'`, acc);
  });

  test("a committed import never changes or goes away; a staged one is a draft", () => {
    const add = (status: string) =>
      Number(
        sqlite
          .prepare(`INSERT INTO imports (account_id, file_name, file_path, file_hash, file_kind, status, parser) VALUES (?, 'f.csv', 'f.csv', ?, 'csv', ?, 'agent')`)
          .run(acc, `h-${status}`, status).lastInsertRowid,
      );
    const staged = add("staged");
    sqlite.prepare(`UPDATE imports SET closing_balance_minor = 5 WHERE id = ?`).run(staged);
    sqlite.prepare(`UPDATE imports SET status = 'committed' WHERE id = ?`).run(staged);
    refused(`UPDATE imports SET closing_balance_minor = 6 WHERE id = ?`, staged);
    refused(`UPDATE imports SET status = 'staged' WHERE id = ?`, staged);
    refused(`DELETE FROM imports WHERE id = ?`, staged);
  });

  test("exchange rates, kept files and metal trades keep their facts", () => {
    sqlite.prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2025-01-02', 'USD', 'CAD', 1.4, 'test')`).run();
    refused(`UPDATE fx_rates SET rate = 1.5 WHERE date = '2025-01-02'`);
    refused(`DELETE FROM fx_rates`);
    const file = Number(
      sqlite.prepare(`INSERT INTO stored_files (sha256, original_name, path, kind, size_bytes) VALUES ('abc', 'a.pdf', 'Other/a.pdf', 'pdf', 10)`).run().lastInsertRowid,
    );
    refused(`UPDATE stored_files SET sha256 = 'def' WHERE id = ?`, file);
    sqlite.prepare(`UPDATE stored_files SET note = 'tax slip' WHERE id = ?`).run(file);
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
