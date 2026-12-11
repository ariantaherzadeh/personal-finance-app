// Daily backups, and a process running older code refusing to touch a database a newer one updated.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-backups-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite, OutdatedAppError } = await import("../src/db/client");
const { dailyBackup, dailyBackupDir, pruneDailyBackups, KEEP_DAILY } = await import("../src/db/backups");
const { createPerson } = await import("../src/lib/services/people");
const dir = dailyBackupDir(tmp);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("an empty database isn't backed up", () => {
  assert.equal(dailyBackup(getSqlite(), tmp, "2030-01-01"), null);
  assert.equal(fs.existsSync(dir), false);
});

test("one full copy a day", () => {
  createPerson("Alex", null, "system");
  const file = dailyBackup(getSqlite(), tmp, "2030-01-02")!;
  assert.ok(file.endsWith("finance-2030-01-02.db"));
  const copy = new Database(file, { readonly: true });
  assert.equal((copy.prepare(`SELECT name FROM people`).get() as { name: string }).name, "Alex");
  copy.close();
  assert.equal(dailyBackup(getSqlite(), tmp, "2030-01-02"), null); // already made today
  assert.deepEqual(fs.readdirSync(dir), ["finance-2030-01-02.db"]); // no temporary files left
});

test("keeps the newest 30 days and the first copy of each month", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "finance-prune-"));
  const days: string[] = [];
  for (let t = Date.UTC(2030, 0, 1); days.length < 100; t += 864e5) days.push(new Date(t).toISOString().slice(0, 10));
  for (const day of days) fs.writeFileSync(path.join(d, `finance-${day}.db`), "");
  fs.writeFileSync(path.join(d, "notes.txt"), "not a backup");
  pruneDailyBackups(d);
  const left = fs.readdirSync(d).filter((f) => f.endsWith(".db")).map((f) => f.slice(8, 18)).sort();
  const firsts = ["2030-01-01", "2030-02-01", "2030-03-01", "2030-04-01"];
  assert.deepEqual(left, [...new Set([...firsts, ...days.slice(-KEEP_DAILY)])].sort());
  assert.ok(fs.existsSync(path.join(d, "notes.txt")));
});

test("after a newer copy of the app updates the database, this one refuses to touch it", async () => {
  await wait(1100); // the check runs at most once a second
  getSqlite(); // fine while the versions match
  // Another process applies a newer database update.
  const other = new Database(path.join(tmp, "finance.db"));
  other.prepare(`INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('newer', ?)`).run(Date.now() + 1e9);
  other.close();
  await wait(1100);
  assert.throws(() => getSqlite(), OutdatedAppError);
  assert.throws(() => createPerson("Sam", null, "system"), OutdatedAppError); // keeps refusing
});
