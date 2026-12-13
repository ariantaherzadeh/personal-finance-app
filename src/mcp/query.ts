import { getReadOnlySqlite } from "@/db/client";

const MAX_ROWS = 2000;

/**
 * Runs one SELECT/WITH statement on a read-only connection. SQLite itself refuses writes on
 * this connection; the statement check just gives the agent a clearer error.
 */
export function runReadOnlyQuery(sql: string, params: unknown[] | Record<string, unknown> = []) {
  const db = getReadOnlySqlite();
  const stmt = db.prepare(sql.trim().replace(/;\s*$/, "")); // prepare() rejects multiple statements
  if (!stmt.reader || !stmt.readonly) throw new Error("Only read queries (SELECT / WITH ... SELECT) are allowed here. Use the write tools to change data.");
  const rows = (Array.isArray(params) ? stmt.all(...params) : stmt.all(params)) as unknown[];
  return { rowCount: rows.length, truncated: rows.length > MAX_ROWS, rows: rows.slice(0, MAX_ROWS) };
}

/** The schema text the agent reads before writing SQL. */
export function schemaDescription(): string {
  const db = getReadOnlySqlite();
  const tables = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name`)
    .all() as { name: string; sql: string }[];
  return `${CONVENTIONS}\n\n## Tables (SQLite DDL)\n\n${tables.map((t) => `${t.sql};`).join("\n\n")}`;
}

export const CONVENTIONS = `# Personal finance database: conventions

- Money is INTEGER cents in *_minor columns. Divide by 100 for display. Each amount has a currency ('CAD' or 'USD').
- Sign is from the owner's point of view: negative = money out / new debt; positive = money in / debt paid down.
  Credit cards, loans and mortgages therefore have NEGATIVE balances. Net worth = sum of all account balances.
- Dates are 'YYYY-MM-DD' text.
- Income vs spending (the app's reports all use this): a transaction is a transfer if \`transfer_id IS NOT NULL\` or its
  category kind is 'transfer' (never income or spending); otherwise its category's kind; uncategorized goes by sign
  (> 0 income, < 0 expense). Spending = -sum(amount_minor) of expense rows, so refunds in an expense category reduce it.
  Income = sum(amount_minor) of income rows.
- Split transactions: \`transaction_parts\` divides a transaction into parts (each with its own amount, category, property,
  person, transfer_id, notes) that add up to its amount; the transaction itself is unchanged. For income, spending,
  categories, people or properties, query the view \`transaction_lines\` (as the app's reports do): one row per whole
  transaction, or per part of a split one (part_id set), with the same column names as transactions. Use \`transactions\`
  for balances and statement checks, where the whole amount is what counts.
- Categories are two levels (parent_id). Join categories twice to roll children up to the parent.
- \`transactions.description_raw\` is the statement text as imported and never changes. \`merchant\` is the display
  description the user (or a rule) set; show COALESCE(merchant, description_raw). \`notes\` holds free-form notes.
- Trips/projects are rows in \`groups\`, linked through \`transaction_groups\`.
- Account balance on date D = latest balance_snapshots row on/before D + sum of the account's transactions after that snapshot date up to D.
  Except metal holdings (accounts.price_symbol set: XAU gold, XAG silver, XPT, XPD): worth quantity held (sum of
  asset_holdings.quantity, in accounts.price_unit) x purity x market_prices.price_usd (whole USD per troy oz, latest on/before D; tracking starts the day the holding
  was added, so there's no value before it),
  in the account's currency. Get it with the SQL function asset_value(account_id, date).
- People: \`people\` (household members). \`transactions.person_id\` = whose transaction it is; \`accounts.owner_person_id\` = whose
  account it is. NULL in either means joint/shared. "Sam's spending" filters on transactions.person_id, not the account owner.
- \`stored_files\` lists every file the user gave Claude, kept under the data folder at \`path\` (e.g. statements/Amex/2025-11-30 amex-nov.pdf);
  \`imports.file_hash\` = \`stored_files.sha256\` for the statement an import came from.
- One account per statement. \`cards\` lists the physical cards on an account (last4, person_id = cardholder), e.g. both
  cardholders on one credit card; \`transactions.card_last4\` is the card used.
- Rental: \`transactions.property_id\` tags a transaction to a property. Which unit it was for, if any, is in \`notes\`.
- Convert currency inline with the SQL function to_ccy(amount_minor, from_currency, to_currency, date), e.g.
  SELECT -sum(to_ccy(t.amount_minor, t.currency, 'CAD', t.date)) FROM transaction_lines t ...
  It uses the Bank of Canada USD/CAD rate on/before that date, and errors when there is none (before 2017-01-03, or
  rates not downloaded yet); try_to_ccy(...) takes the same arguments and gives NULL instead.
- Totals: the user reads them converted into USD by default (they can switch the app to CAD). Unless they ask for CAD,
  report sums in USD. accounts.country ('CA' or 'US') only says where an account is held.`;
