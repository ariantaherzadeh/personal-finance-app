import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-migrations-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { DB_PATH, ROOT, getSqlite } = await import("../src/db/client");
const { backupBeforeMigrate, pendingMigrations } = await import("../src/db/migrations");
const folder = path.join(ROOT, "drizzle");

test("a new database is fully migrated and needs no backup", () => {
  const sqlite = getSqlite();
  assert.deepEqual(pendingMigrations(sqlite, folder), []);
  assert.equal(fs.existsSync(path.join(tmp, "backups")), false);
  assert.equal(backupBeforeMigrate(sqlite, DB_PATH, folder), null);
});

test("a pending update makes a full copy first", () => {
  const sqlite = getSqlite();
  sqlite.prepare(`INSERT INTO people (name) VALUES ('Backup check')`).run();
  // A migrations folder whose journal has one update this database hasn't applied.
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), "finance-fake-drizzle-"));
  fs.mkdirSync(path.join(fake, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta", "_journal.json"), "utf8"));
  journal.entries.push({ idx: journal.entries.length, version: "6", when: Date.now() + 1000, tag: "9999_future", breakpoints: true });
  fs.writeFileSync(path.join(fake, "meta", "_journal.json"), JSON.stringify(journal));

  assert.deepEqual(pendingMigrations(sqlite, fake), ["9999_future"]);
  const file = backupBeforeMigrate(sqlite, DB_PATH, fake)!;
  assert.match(path.basename(file), /^finance-.*-before-9999_future\.db$/);
  assert.equal(path.dirname(file), path.join(tmp, "backups"));

  const copy = new Database(file, { readonly: true });
  assert.equal((copy.prepare(`SELECT count(*) AS n FROM people WHERE name = 'Backup check'`).get() as { n: number }).n, 1);
  copy.close();
});
