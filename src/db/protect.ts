/**
 * History protection, enforced by SQLite itself so a bug anywhere (a service, a script, a
 * migration) fails loudly instead of quietly rewriting the past. Facts stay as they were recorded;
 * interpretations (categories, names, notes, who it belongs to) stay editable.
 *
 * - Transactions: account, date, amount, currency, statement text, card, import and fingerprint never
 *   change, and transactions are never deleted. Category, description, notes, person, property and
 *   transfer link stay editable.
 * - Balances: never deleted; account and date never change; a balance that came from a statement
 *   never changes at all. A balance entered by hand can be set again (the change is logged).
 * - Imports: once committed or discarded, nothing about them changes and they're never deleted.
 * - Kept files: contents hash, name, path, kind and size never change.
 * - Metal purchases and sales: date, quantity and amount never change.
 * - Exchange rates: a day's rate never changes and is never deleted.
 * - Accounts: type, currency and metal never change.
 * - Every row's id and created_at never change.
 * - The change history (audit log) is append-only: entries can't be edited or deleted.
 *
 * The triggers ask the connection's finance_history_change_allowed() function, which is 1 only
 * inside allowHistoryChange(): database updates that declare they change data. On a
 * connection without the function (another tool opening the file), the triggers refuse with an
 * error, which is also the safe outcome. They're dropped and re-created each time the app opens the
 * database, so they're always current, including after a migration rebuilds a table.
 */
import type Database from "better-sqlite3";

let allowed = 0;

/** Runs `fn` with history changes allowed: only for database updates that declare `-- finance:changes-data`. */
export function allowHistoryChange<T>(fn: () => T): T {
  allowed++;
  try {
    return fn();
  } finally {
    allowed--;
  }
}

export function registerProtectionFunction(sqlite: Database.Database) {
  sqlite.function("finance_history_change_allowed", { deterministic: false }, () => (allowed > 0 ? 1 : 0));
}

const ALLOWED = "finance_history_change_allowed() = 0";
const changed = (cols: string[]) => cols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
const quote = (message: string) => message.replace(/'/g, "''");

/** A trigger refusing any change to `cols` on `table` (optionally only when `when` also holds). */
function lockColumns(name: string, table: string, cols: string[], message: string, when?: string) {
  return `
    CREATE TRIGGER ${name} BEFORE UPDATE OF ${cols.join(", ")} ON ${table}
    WHEN ${ALLOWED} AND (${changed(cols)})${when ? ` AND (${when})` : ""}
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: ${quote(message)}'); END`;
}

function refuseDelete(name: string, table: string, message: string, when?: string) {
  return `
    CREATE TRIGGER ${name} BEFORE DELETE ON ${table}
    WHEN ${ALLOWED}${when ? ` AND (${when})` : ""}
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: ${quote(message)}'); END`;
}

const LOCKED_TX_COLUMNS = ["id", "account_id", "date", "amount_minor", "currency", "description_raw", "card_last4", "import_id", "fingerprint", "created_at"];

/** Tables whose rows keep their id and created_at for good (transactions are covered above). */
const IDENTITY: Record<string, string[]> = {
  people: ["id", "created_at"],
  accounts: ["id", "created_at"],
  cards: ["id", "account_id", "last4", "created_at"],
  categories: ["id"],
  properties: ["id"],
  groups: ["id", "created_at"],
  rules: ["id", "created_at"],
  subscriptions: ["id", "created_at"],
  budgets: ["id"],
  imports: ["id", "created_at"],
  balance_snapshots: ["id", "account_id", "date", "created_at"],
  asset_holdings: ["id", "account_id", "created_at"],
  stored_files: ["id", "created_at"],
  transaction_parts: ["id", "transaction_id", "created_at"],
};

const TRIGGERS: Record<string, string> = {
  protect_transaction_history: lockColumns(
    "protect_transaction_history",
    "transactions",
    LOCKED_TX_COLUMNS,
    "a transaction's account, date, amount, currency, statement text, card or import can't be changed",
  ),
  protect_transaction_delete: refuseDelete("protect_transaction_delete", "transactions", "transactions can't be deleted"),
  protect_snapshot_delete: refuseDelete("protect_snapshot_delete", "balance_snapshots", "balances can't be deleted; set a new one instead"),
  protect_statement_balance: lockColumns(
    "protect_statement_balance",
    "balance_snapshots",
    ["balance_minor", "source", "import_id"],
    "a balance that came from a statement can't be changed",
    "OLD.source = 'statement'",
  ),
  protect_closed_import: `
    CREATE TRIGGER protect_closed_import BEFORE UPDATE ON imports
    WHEN ${ALLOWED} AND OLD.status != 'staged'
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: a committed or discarded import can''t be changed'); END`,
  protect_import_delete: refuseDelete("protect_import_delete", "imports", "a committed or discarded import can't be deleted", "OLD.status != 'staged'"),
  protect_stored_file: lockColumns(
    "protect_stored_file",
    "stored_files",
    ["sha256", "original_name", "path", "kind", "size_bytes"],
    "a kept file's contents, name and location can't be changed",
  ),
  protect_holding_history: lockColumns(
    "protect_holding_history",
    "asset_holdings",
    ["date", "quantity", "amount_minor"],
    "a purchase or sale's date, quantity and amount can't be changed",
  ),
  protect_fx_rate: `
    CREATE TRIGGER protect_fx_rate BEFORE UPDATE ON fx_rates
    WHEN ${ALLOWED}
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: an exchange rate can''t be changed'); END`,
  protect_fx_delete: refuseDelete("protect_fx_delete", "fx_rates", "exchange rates can't be deleted"),
  protect_account_kind: lockColumns(
    "protect_account_kind",
    "accounts",
    ["type", "currency", "price_symbol", "price_unit"],
    "an account's type, currency and metal can't be changed; open a new account instead",
  ),
  ...Object.fromEntries(
    Object.entries(IDENTITY).map(([table, cols]) => [
      `protect_${table}_identity`,
      lockColumns(`protect_${table}_identity`, table, cols, `${cols.join(", ")} on ${table} can't be changed`),
    ]),
  ),
  protect_audit_delete: `
    CREATE TRIGGER protect_audit_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'finance: the change history (audit log) can''t be deleted'); END`,
  protect_audit_update: `
    CREATE TRIGGER protect_audit_update BEFORE UPDATE ON audit_log
    WHEN ${ALLOWED}
    BEGIN SELECT RAISE(ABORT, 'finance: the change history (audit log) can''t be edited'); END`,
};

export const PROTECTION_TRIGGERS = Object.keys(TRIGGERS);

/** (Re-)creates every protection trigger. */
export function installProtections(sqlite: Database.Database) {
  sqlite.transaction(() => {
    for (const [name, sql] of Object.entries(TRIGGERS)) {
      sqlite.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
      sqlite.prepare(sql).run();
    }
  })();
}

/** Names of protection triggers missing from the database (the health check reports them). */
export function missingProtections(sqlite: Database.Database): string[] {
  const have = new Set((sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as { name: string }[]).map((r) => r.name));
  return PROTECTION_TRIGGERS.filter((t) => !have.has(t));
}
