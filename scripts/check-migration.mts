/**
 * Dry run of pending database updates on a COPY of a database. Your database is opened read-only
 * and never changed. Prints row counts and money totals before and after, so you can see what an
 * update would do before the app applies it for real.
 *
 *   npm run db:check                 # checks ./data (your real data)
 *   npm run db:check -- .demo-data   # checks another data folder
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { pendingMigrations } from "../src/db/migrations";

const ROOT = path.resolve(import.meta.dirname, "..");
const dataDir = path.resolve(process.argv[2] ?? path.join(ROOT, "data"));
const source = path.join(dataDir, "finance.db");
if (!fs.existsSync(source)) {
  console.log(`No database at ${source}. Nothing to check.`);
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-check-"));
const copy = path.join(tmp, "finance.db");
const src = new Database(source, { readonly: true, fileMustExist: true });
src.prepare(`VACUUM INTO ?`).run(copy);
const pending = pendingMigrations(src, path.join(ROOT, "drizzle"));
src.close();

type Stats = { tables: Map<string, number>; accounts: Map<string, { n: number; sum: number }>; checks: Map<string, number> };

function stats(db: Database.Database): Stats {
  const q = <T,>(sql: string): T[] => {
    try {
      return db.prepare(sql).all() as T[];
    } catch {
      return [];
    }
  };
  const tables = new Map<string, number>();
  for (const { name } of q<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY name`,
  )) {
    tables.set(name, (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n);
  }
  const accounts = new Map<string, { n: number; sum: number }>();
  for (const r of q<{ name: string; n: number; sum: number }>(
    `SELECT a.name || ' (#' || a.id || ', ' || a.currency || ')' AS name, count(t.id) AS n, COALESCE(sum(t.amount_minor), 0) AS sum
     FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id GROUP BY a.id ORDER BY a.id`,
  )) {
    accounts.set(r.name, { n: r.n, sum: r.sum });
  }
  const checks = new Map<string, number>();
  const one = (label: string, sql: string) => {
    const r = q<{ v: number }>(sql)[0];
    if (r) checks.set(label, r.v ?? 0);
  };
  one("All transactions, total amount (cents, any currency)", `SELECT sum(amount_minor) AS v FROM transactions`);
  one("Balance snapshots, total (cents)", `SELECT sum(balance_minor) AS v FROM balance_snapshots`);
  one("Transactions with a category", `SELECT count(*) AS v FROM transactions WHERE category_id IS NOT NULL`);
  one("Transactions with a person", `SELECT count(*) AS v FROM transactions WHERE person_id IS NOT NULL`);
  one("Transactions with a property", `SELECT count(*) AS v FROM transactions WHERE property_id IS NOT NULL`);
  one("Transactions with notes", `SELECT count(*) AS v FROM transactions WHERE notes IS NOT NULL AND notes != ''`);
  one("Transfer legs", `SELECT count(*) AS v FROM transactions WHERE transfer_id IS NOT NULL`);
  return { tables, accounts, checks };
}

const money = (c: number) => (c / 100).toLocaleString("en-CA", { minimumFractionDigits: 2 });

function compare(title: string, before: Map<string, string>, after: Map<string, string>) {
  console.log(`\n${title}`);
  let changed = 0;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(key) ?? "(none)";
    const a = after.get(key) ?? "(none)";
    const mark = a === b ? " " : "*";
    if (a !== b) changed++;
    console.log(`${mark} ${key.padEnd(52)} ${b.padStart(22)}  →  ${a}`);
  }
  return changed;
}

try {
  if (pending.length === 0) {
    console.log(`${source} is up to date: no pending database updates.`);
  } else {
    await dryRun();
  }
} finally {
  // The copy holds financial data: never leave it behind.
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function dryRun() {
  console.log(`Database: ${source}\nPending updates: ${pending.join(", ")}\nRunning them on a copy (your database is not touched)…`);

  const beforeDb = new Database(copy, { readonly: true });
  const before = stats(beforeDb);
  beforeDb.close();

  process.env.FINANCE_DATA_DIR = tmp;
  process.env.FINANCE_ROOT = ROOT;
  process.env.FINANCE_FX_OFFLINE = "1";
  const { getSqlite } = await import("../src/db/client");
  const after = stats(getSqlite());

  const fmtCount = (m: Map<string, number>) => new Map([...m].map(([k, v]) => [k, String(v)]));
  let changed = compare("Rows per table", fmtCount(before.tables), fmtCount(after.tables));
  changed += compare(
    "Transactions per account (count · total)",
    new Map([...before.accounts].map(([k, v]) => [k, `${v.n} · ${money(v.sum)}`])),
    new Map([...after.accounts].map(([k, v]) => [k, `${v.n} · ${money(v.sum)}`])),
  );
  changed += compare("Checks", fmtCount(before.checks), fmtCount(after.checks));
  console.log(
    changed === 0
      ? "\nNo differences: the updates don't change any counts or totals."
      : `\n${changed} line(s) marked * changed. Make sure each one is expected before starting the app on this database.`,
  );
}
