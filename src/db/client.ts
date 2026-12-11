import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";
import { backupBeforeMigrate } from "./migrations";
import { seedDefaults } from "./seed";
import { registerSqlFunctions } from "../lib/fx";
import { registerAssetFunctions } from "../lib/metals";

/** Project root. The MCP server sets FINANCE_ROOT so it works from any working directory. */
export const ROOT = process.env.FINANCE_ROOT ?? process.cwd();
/** Where the database and kept statement files (statements/; before them, files/) live. Override with FINANCE_DATA_DIR (tests use a temp dir). */
export const DATA_DIR = process.env.FINANCE_DATA_DIR ?? path.join(ROOT, "data");
export const DB_PATH = path.join(DATA_DIR, "finance.db");

export type DB = BetterSQLite3Database<typeof schema>;

type Handles = { sqlite: Database.Database; db: DB };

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
  seedDefaults(db);
  registerSqlFunctions(sqlite, ratesConnection());
  registerAssetFunctions(sqlite, ratesConnection());
  return { sqlite, db };
}

/** Shared read-write connection (one per process; survives Next.js hot reloads). */
export function getDb(): DB {
  g.__financeDb ??= open();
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
