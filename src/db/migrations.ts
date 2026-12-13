/** Helpers around Drizzle migrations: what's pending, and a backup before applying it. */
import crypto from "node:crypto";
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

/**
 * What a database update must leave exactly as it was, unless it declares otherwise: every row of
 * these tables, in these columns. A table added by the update isn't compared; a column renamed or
 * dropped makes its table differ.
 */
const PROTECTED: Record<string, string[]> = {
  transactions: ["id", "account_id", "date", "amount_minor", "currency", "description_raw", "merchant", "category_id", "property_id", "card_last4", "person_id", "transfer_id", "notes", "import_id"],
  balance_snapshots: ["account_id", "date", "balance_minor", "source"],
  asset_holdings: ["id", "account_id", "date", "quantity", "amount_minor"],
  accounts: ["id", "name", "type", "currency", "owner_person_id", "archived", "price_symbol", "price_unit", "purity"],
  people: ["id", "name", "aliases"],
  categories: ["id", "name", "parent_id", "kind"],
  transaction_parts: ["id", "transaction_id", "amount_minor", "category_id", "property_id", "person_id", "transfer_id", "notes"],
  transaction_groups: ["transaction_id", "group_id"],
  groups: ["id", "name"],
  properties: ["id", "name", "currency"],
  budgets: ["category_id", "amount_minor", "currency"],
  rules: ["id", "pattern", "category_id", "set_merchant", "set_person_id", "set_property_id"],
  imports: ["id", "account_id", "status", "closing_balance_minor"],
  stored_files: ["sha256", "path"],
  audit_log: ["id", "action", "summary", "undo"],
};

/** A fingerprint of each protected table (row count and a hash of its rows), or why it couldn't be read. */
export function dataDigest(sqlite: Database.Database): Map<string, string> {
  const out = new Map<string, string>();
  for (const [table, cols] of Object.entries(PROTECTED)) {
    try {
      const hash = crypto.createHash("sha256");
      let n = 0;
      const stmt = sqlite.prepare(`SELECT ${cols.join(", ")} FROM "${table}" ORDER BY ${cols.join(", ")}`).raw();
      for (const row of stmt.iterate()) {
        hash.update(JSON.stringify(row));
        n++;
      }
      out.set(table, `${n} rows ${hash.digest("hex").slice(0, 16)}`);
    } catch (e) {
      out.set(table, `unreadable: ${(e as Error).message}`);
    }
  }
  return out;
}

/** Tables whose fingerprint differs between two digests (tables missing before are new: skipped). */
export function digestDifferences(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...before].filter(([t, v]) => !v.startsWith("unreadable") && after.get(t) !== v).map(([t, v]) => `${t}: ${v} → ${after.get(t)}`);
}

/**
 * A migration that is meant to change existing data says so on a line of its SQL file:
 *   -- finance:changes-data <why>
 * Returns those reasons for the pending migrations.
 */
export function declaredDataChanges(folder: string, pending: string[]): string[] {
  const reasons: string[] = [];
  for (const tag of pending) {
    const file = path.join(folder, `${tag}.sql`);
    if (!fs.existsSync(file)) continue;
    for (const m of fs.readFileSync(file, "utf8").matchAll(/^--\s*finance:changes-data\b(.*)$/gm)) reasons.push(`${tag}: ${m[1].trim() || "(no reason given)"}`);
  }
  return reasons;
}
