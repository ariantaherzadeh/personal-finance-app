import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";
import { dailyBackup, localDate } from "./backups";
import { appliedVersion, backupBeforeMigrate, dataDigest, declaredDataChanges, digestDifferences, pendingMigrations } from "./migrations";
import { allowHistoryChange, installProtections, registerProtectionFunction } from "./protect";
import { seedDefaults } from "./seed";
import { dropViews, installViews } from "./views";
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
  if (!g.__financeRates) {
    g.__financeRates = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    registerProtectionFunction(g.__financeRates);
  }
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
  registerProtectionFunction(sqlite);
  const migrationsFolder = path.join(ROOT, "drizzle");
  const pending = pendingMigrations(sqlite, migrationsFolder);
  if (pending.length) {
    dropViews(sqlite);
    applyMigrations(sqlite, db, migrationsFolder, pending);
  }
  sqlite.pragma("foreign_keys = ON");
  installProtections(sqlite);
  installViews(sqlite);
  const version = appliedVersion(sqlite);
  seedDefaults(db);
  registerSqlFunctions(sqlite, ratesConnection());
  registerAssetFunctions(sqlite, ratesConnection());
  const handles = { sqlite, db, version, checkedAt: Date.now(), backupDay: "" };
  runDailyBackup(handles);
  return handles;
}

/**
 * Applies pending database updates and checks they did only what they say. After a backup, it takes
 * a fingerprint of the data (src/db/migrations.ts dataDigest), runs the updates, and compares. If
 * any protected data changed and no update declared `-- finance:changes-data`, or a row now points
 * at a missing one, the database is put back from the backup and the app refuses to start: an
 * update can't silently rewrite your history.
 */
function applyMigrations(sqlite: Database.Database, db: DB, folder: string, pending: string[]) {
  const backup = backupBeforeMigrate(sqlite, DB_PATH, folder);
  const declared = declaredDataChanges(folder, pending);
  const before = dataDigest(sqlite);
  // A migration that declares it changes data may update or delete protected history.
  const run = () => migrate(db, { migrationsFolder: folder });
  if (declared.length) allowHistoryChange(run);
  else run();
  const problems: string[] = [];
  const broken = sqlite.pragma("foreign_key_check") as unknown[];
  if (broken.length) problems.push(`${broken.length} rows point at missing rows: ${JSON.stringify(broken.slice(0, 5))}`);
  const changed = digestDifferences(before, dataDigest(sqlite));
  if (changed.length && declared.length) {
    console.error(`[finance] Database update changed data, as declared (${declared.join("; ")}): ${changed.join("; ")}`);
  } else if (changed.length) {
    problems.push(`it changed existing data without declaring it (-- finance:changes-data): ${changed.join("; ")}`);
  }
  if (!problems.length) return;
  sqlite.close();
  if (backup) {
    for (const ext of ["-wal", "-shm"]) fs.rmSync(DB_PATH + ext, { force: true });
    fs.copyFileSync(backup, DB_PATH);
  }
  throw new Error(
    `Database update ${pending.join(", ")} was rejected: ${problems.join("; ")}. ` +
      (backup ? `Your database was restored from ${backup}, unchanged. ` : "") +
      "Run the previous version of the app until the update is fixed.",
  );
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
    registerProtectionFunction(ro); // so a refused write reports "readonly", not a missing function
    registerSqlFunctions(ro, ratesConnection());
    registerAssetFunctions(ro, ratesConnection());
    g.__financeRo = ro;
  }
  return g.__financeRo;
}

export { schema };
