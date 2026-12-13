import type Database from "better-sqlite3";

/**
 * SQL views, re-created each time the app opens the database (like the protection triggers), so
 * their definition lives here in code. They are dropped before database updates run: SQLite refuses
 * to rebuild a table (as some updates do) while a view refers to it.
 */
const VIEWS: Record<string, string> = {
  /**
   * What reports count: every transaction, except that a split transaction counts as its parts.
   * A line has the transaction's id, account, date, currency and statement text, and its own
   * amount, category, property, person, transfer and notes. part_id is NULL for a whole transaction.
   */
  transaction_lines: `
    SELECT t.id, NULL AS part_id, t.account_id, t.import_id, t.date, t.currency, t.amount_minor,
           t.description_raw, t.merchant, t.card_last4, t.category_id, t.property_id, t.person_id,
           t.transfer_id, t.notes
    FROM transactions t
    WHERE NOT EXISTS (SELECT 1 FROM transaction_parts p WHERE p.transaction_id = t.id)
    UNION ALL
    SELECT t.id, p.id AS part_id, t.account_id, t.import_id, t.date, t.currency, p.amount_minor,
           t.description_raw, t.merchant, t.card_last4, p.category_id, p.property_id, p.person_id,
           p.transfer_id, COALESCE(p.notes, t.notes) AS notes
    FROM transaction_parts p JOIN transactions t ON t.id = p.transaction_id`,
};

export function dropViews(sqlite: Database.Database) {
  for (const name of Object.keys(VIEWS)) sqlite.exec(`DROP VIEW IF EXISTS ${name}`);
}

/** Creates every view as defined above, replacing an older definition. */
export function installViews(sqlite: Database.Database) {
  sqlite.transaction(() => {
    dropViews(sqlite);
    for (const [name, sql] of Object.entries(VIEWS)) sqlite.exec(`CREATE VIEW ${name} AS ${sql}`);
  })();
}
