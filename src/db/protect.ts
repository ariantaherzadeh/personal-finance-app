/**
 * History protection, enforced by SQLite itself so a bug anywhere (a service, a script, a
 * migration) fails loudly instead of quietly rewriting the past:
 *
 * - A transaction's account, date, amount, currency, statement text, card, import and fingerprint
 *   never change. Its category, description, notes, person, property and transfer link stay editable.
 * - Transactions and balance snapshots are only deleted by undo (undoAudit).
 * - The audit log is append-only: entries can't be deleted, and only their `undone` flag changes.
 *
 * The triggers ask the connection's finance_history_change_allowed() function, which is 1 only
 * inside allowHistoryChange() (undo, and database updates that declare they change data). On a
 * connection without the function (another tool opening the file), the triggers refuse with an
 * error, which is also the safe outcome. They're dropped and re-created each time the app opens the
 * database, so they're always current, including after a migration rebuilds a table.
 */
import type Database from "better-sqlite3";

let allowed = 0;

/** Runs `fn` with history changes allowed (undo, data-changing migrations). Not re-entrant across processes. */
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

const LOCKED_TX_COLUMNS = ["account_id", "date", "amount_minor", "currency", "description_raw", "card_last4", "import_id", "fingerprint"];

const TRIGGERS: Record<string, string> = {
  protect_transaction_history: `
    CREATE TRIGGER protect_transaction_history BEFORE UPDATE OF ${LOCKED_TX_COLUMNS.join(", ")} ON transactions
    WHEN finance_history_change_allowed() = 0 AND (${LOCKED_TX_COLUMNS.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ")})
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: a transaction''s account, date, amount, currency, statement text, card or import can''t be changed'); END`,
  protect_transaction_delete: `
    CREATE TRIGGER protect_transaction_delete BEFORE DELETE ON transactions
    WHEN finance_history_change_allowed() = 0
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: transactions are only removed by undoing the change that added them'); END`,
  protect_snapshot_delete: `
    CREATE TRIGGER protect_snapshot_delete BEFORE DELETE ON balance_snapshots
    WHEN finance_history_change_allowed() = 0
    BEGIN SELECT RAISE(ABORT, 'finance: history is protected: balances are only removed by undoing the change that set them'); END`,
  protect_audit_delete: `
    CREATE TRIGGER protect_audit_delete BEFORE DELETE ON audit_log
    BEGIN SELECT RAISE(ABORT, 'finance: the change history (audit log) can''t be deleted'); END`,
  protect_audit_update: `
    CREATE TRIGGER protect_audit_update BEFORE UPDATE ON audit_log
    WHEN finance_history_change_allowed() = 0 AND (OLD.id IS NOT NEW.id OR OLD.at IS NOT NEW.at OR OLD.actor IS NOT NEW.actor
      OR OLD.action IS NOT NEW.action OR OLD.summary IS NOT NEW.summary OR OLD.details IS NOT NEW.details OR OLD.undo IS NOT NEW.undo)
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
