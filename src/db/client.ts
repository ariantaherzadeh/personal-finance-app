import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";
import { dailyBackup, localDate } from "./backups";
import { appliedVersion, backupBeforeMigrate } from "./migrations";
import { seedDefaults } from "./seed";
import { registerSqlFunctions } from "../lib/fx";
import { registerAssetFunctions } from "../lib/metals";

/** Project root. The MCP server sets FINANCE_ROOT so it works from any working directory. */
export const ROOT = process.env.FINANCE_ROOT ?? process.cwd();
/** Where the database and kept statement files (statements/; before them, files/) live. Override with FINANCE_DATA_DIR (tests use a temp dir). */
export const DATA_DIR = process.env.FINANCE_DATA_DIR ?? path.join(ROOT, "data");
export const DB_PATH = path.join(DATA_DIR, "finance.db");

export type DB = BetterSQLite3Database<typeof schema>;

type Handles = {
  sqlite: Database.Database;
  db: DB;
  /** The last database update this process's code knows about (see checkCurrent). */
  version: number;
  /** When the version and the daily backup were last checked, and the day of the last backup check. */
  checkedAt: number;
  backupDay: string;
};

const g = globalThis as unknown as {
  __financeDb?: Handles;
  __financeRo?: Database.Database;
  __financeRates?: Database.Database;
};

/**
 * A separate connection used only to load FX rates and asset values. SQL functions such as to_ccy() run
 * inside another query, and better-sqlite3 cannot run a second statement on a connection
 * that is busy, so the rate lookup needs its own.
 */
function ratesConnection(): Database.Database {
  g.__financeRates ??= new Database(DB_PATH, { readonly: true, fileMustExist: true });
  return g.__financeRates;
}

function open(): Handles {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const sqlite = new Database(DB_PATH);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("busy_timeout = 5000");
  const db = drizzle(sqlite, { schema });
  // Migrations that rebuild a table (DROP + re-create) must run with foreign keys off, or the
  // DROP cascades into child tables. The pragma is ignored inside a transaction, so set it here.
  sqlite.pragma("foreign_keys = OFF");
  const migrationsFolder = path.join(ROOT, "drizzle");
  backupBeforeMigrate(sqlite, DB_PATH, migrationsFolder);
  migrate(db, { migrationsFolder });
  const broken = sqlite.pragma("foreign_key_check") as unknown[];
  if (broken.length) throw new Error(`Database migration left ${broken.length} broken references: ${JSON.stringify(broken.slice(0, 5))}`);
  sqlite.pragma("foreign_keys = ON");
  const version = appliedVersion(sqlite);
  seedDefaults(db);
  registerSqlFunctions(sqlite, ratesConnection());
  registerAssetFunctions(sqlite, ratesConnection());
  const handles = { sqlite, db, version, checkedAt: Date.now(), backupDay: "" };
  runDailyBackup(handles);
  return handles;
}

/** Thrown when another copy of the app updated the database after this one started. */
export class OutdatedAppError extends Error {}

function runDailyBackup(h: Handles) {
  const day = localDate();
  if (h.backupDay === day) return;
  h.backupDay = day;
  try {
    const file = dailyBackup(h.sqlite, DATA_DIR, day);
    if (file) console.error(`[finance] Daily backup: ${file}`);
  } catch (e) {
    // A failed backup must never stop you using the app; it's tried again tomorrow (or on restart).
    console.error(`[finance] Daily backup failed: ${(e as Error).message}`);
  }
}

/**
 * The web app and the Claude connection (MCP server) are separate processes on one database. If
 * one is restarted with newer code, it updates the database while the other keeps running the old
 * code, which could misread or miswrite the new structure. So each process remembers the update it
 * started with and, once the database is newer, refuses to read or write until it's restarted.
 * Checked at most once a second; the same check makes the daily backup when the date changes.
 */
function checkCurrent(h: Handles) {
  const now = Date.now();
  if (now - h.checkedAt < 1000) return;
  h.checkedAt = now;
  const current = appliedVersion(h.sqlite);
  if (current > h.version) {
    h.checkedAt = 0; // keep refusing
    throw new OutdatedAppError(
      "The database was updated by a newer version of this app since this one started. Restart it " +
        "(the web app: stop and start it again; Claude: reconnect the finance MCP server) to use it safely.",
    );
  }
  runDailyBackup(h);
}

/** Shared read-write connection (one per process; survives Next.js hot reloads). */
export function getDb(): DB {
  g.__financeDb ??= open();
  checkCurrent(g.__financeDb);
  return g.__financeDb.db;
}

export function getSqlite(): Database.Database {
  getDb();
  return g.__financeDb!.sqlite;
}

/** A connection SQLite itself refuses to write through. Used for agent SQL queries. */
export function getReadOnlySqlite(): Database.Database {
  getDb(); // make sure the file exists and is migrated
  if (!g.__financeRo) {
    const ro = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    registerSqlFunctions(ro, ratesConnection());
    registerAssetFunctions(ro, ratesConnection());
    g.__financeRo = ro;
  }
  return g.__financeRo;
}

export { schema };
