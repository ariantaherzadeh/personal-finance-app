/** Helpers around Drizzle migrations: what's pending, and a backup before applying it. */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

type JournalEntry = { idx: number; when: number; tag: string };

/** Migrations in `folder` that this database hasn't applied yet (Drizzle applies those newer than its last one). */
export function pendingMigrations(sqlite: Database.Database, folder: string): string[] {
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta", "_journal.json"), "utf8")) as { entries: JournalEntry[] };
  const last = appliedVersion(sqlite);
  return journal.entries.filter((e) => e.when > last).map((e) => e.tag);
}

/** The newest database update applied (its journal timestamp); 0 for a new database. */
export function appliedVersion(sqlite: Database.Database): number {
  const hasTable = sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'`).get();
  if (!hasTable) return 0;
  return Number((sqlite.prepare(`SELECT max(created_at) AS t FROM __drizzle_migrations`).get() as { t: number | null }).t ?? 0);
}

/** True if the database already holds tables (so there is something to lose). */
function hasData(sqlite: Database.Database) {
  return !!sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get();
}

/**
 * Before applying migrations to an existing database, writes a full copy to
 * `<data dir>/backups/finance-<time>-before-<first pending migration>.db`. Restore by stopping
 * the app and copying the file back over finance.db. Returns the backup path, if one was made.
 */
export function backupBeforeMigrate(sqlite: Database.Database, dbPath: string, folder: string): string | null {
  const pending = pendingMigrations(sqlite, folder);
  if (pending.length === 0 || !hasData(sqlite)) return null;
  const dir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `finance-${stamp}-before-${pending[0]}.db`);
  // VACUUM INTO writes a consistent copy, including anything still in the WAL file.
  sqlite.prepare(`VACUUM INTO ?`).run(file);
  console.error(`[finance] Backed up the database before ${pending.length} update(s) (${pending.join(", ")}): ${file}`);
  return file;
}
