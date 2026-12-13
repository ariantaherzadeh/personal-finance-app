/**
 * Database schema (SQLite via Drizzle).
 *
 * Conventions — read these before querying:
 * - Money is stored as INTEGER minor units (cents) in `*_minor` columns. Never floats.
 * - Every amount carries a `currency` ('CAD' | 'USD').
 * - Transaction sign is from the owner's point of view:
 *     negative = money leaving you (purchase, fee, loan payment out of chequing)
 *     positive = money coming to you (salary, refund, credit-card payment received by the card)
 *   So the balance of every account is simply "snapshot + sum(amount)". Liabilities
 *   (credit cards, loans, mortgages) therefore have negative balances, and net worth is
 *   the plain sum of all account balances.
 * - Dates are ISO strings: 'YYYY-MM-DD'. Timestamps are ISO datetime strings.
 * - Transfers between your own accounts share a `transfer_id`. What counts as income,
 *   spending or a transfer is defined once in `src/lib/services/flows.ts`.
 * - Ownership is tagged twice, both pointing at `people` (NULL = joint / shared):
 *   `accounts.owner_person_id` (whose account) and `transactions.person_id` (whose spending).
 * - One account per statement. A credit card account can have several physical cards
 *   (`cards`: last 4 digits and cardholder); `transactions.card_last4` says which card was used.
 * - Rental property: `transactions.property_id` tags a transaction to a property. Which unit
 *   it was for, if any, goes in the notes; detailed bookkeeping happens elsewhere.
 */
import { sql } from "drizzle-orm";
import {
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  index,
} from "drizzle-orm/sqlite-core";

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;

export const CURRENCIES = ["CAD", "USD"] as const;
export type Currency = (typeof CURRENCIES)[number];

export const ACCOUNT_TYPES = [
  "chequing",
  "savings",
  "credit_card",
  "line_of_credit",
  "loan",
  "mortgage",
  "investment",
  "retirement",
  "property",
  "vehicle",
  "cash",
  "other_asset",
  "other_liability",
] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const LIABILITY_TYPES: readonly AccountType[] = [
  "credit_card",
  "line_of_credit",
  "loan",
  "mortgage",
  "other_liability",
];

/** Metals with a daily market price (ISO 4217 codes): gold, silver, platinum, palladium. */
export const METALS = ["XAU", "XAG", "XPT", "XPD"] as const;
export type Metal = (typeof METALS)[number];
export const METAL_UNITS = ["troy_oz", "g", "kg"] as const;
export type MetalUnit = (typeof METAL_UNITS)[number];

/** Household members. Transactions and accounts can belong to one, or be joint (NULL). */
export const people = sqliteTable("people", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  /** Comma-separated names as printed on statements (e.g. a full name), for cardholder matching. */
  aliases: text("aliases"),
  createdAt: text("created_at").notNull().default(now),
});

export const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  institution: text("institution"),
  type: text("type", { enum: ACCOUNT_TYPES }).notNull(),
  currency: text("currency", { enum: CURRENCIES }).notNull(),
  country: text("country", { enum: ["CA", "US"] }).notNull(),
  /** Last 4 digits (card number for credit cards) to match statements and rows to accounts. */
  mask: text("mask"),
  /** Whose account this is; NULL = joint. */
  ownerPersonId: integer("owner_person_id").references(() => people.id),
  /** Optional property this account belongs to (e.g. the rental's mortgage). */
  propertyId: integer("property_id").references(() => properties.id),
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  notes: text("notes"),
  /**
   * Market-priced asset (e.g. physical gold): the metal it holds. When set, the account's value
   * is quantity held (asset_holdings) x market price (market_prices), not balance snapshots.
   */
  priceSymbol: text("price_symbol", { enum: METALS }),
  /** Unit the quantities are entered in. */
  priceUnit: text("price_unit", { enum: METAL_UNITS }),
  /** Share of pure metal, e.g. 0.75 for 18k jewellery; NULL = pure (bullion). */
  purity: real("purity"),
  createdAt: text("created_at").notNull().default(now),
});

/** Physical cards on an account (e.g. a second cardholder's card on the same credit card statement). */
export const cards = sqliteTable(
  "cards",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    last4: text("last4").notNull(),
    /** Cardholder; NULL = not tied to one person. */
    personId: integer("person_id").references(() => people.id),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("cards_account_last4").on(t.accountId, t.last4)],
);

export const categories = sqliteTable(
  "categories",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    parentId: integer("parent_id"),
    kind: text("kind", { enum: ["income", "expense", "transfer"] }).notNull(),
    color: text("color"),
  },
  (t) => [uniqueIndex("categories_name_parent").on(t.name, t.parentId)],
);

/** A statement file brought into the app. Rows sit in `staged_transactions` until committed. */
export const imports = sqliteTable(
  "imports",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    fileName: text("file_name").notNull(),
    /** Path of the stored copy under data/files/. */
    filePath: text("file_path").notNull(),
    fileHash: text("file_hash").notNull(),
    fileKind: text("file_kind", { enum: ["csv", "xlsx", "pdf", "other"] }).notNull(),
    status: text("status", { enum: ["staged", "committed", "discarded"] })
      .notNull()
      .default("staged"),
    /** Who produced the rows: the app's own Claude call, an agent over MCP, or manual entry. */
    parser: text("parser", { enum: ["claude_api", "agent", "manual"] }).notNull(),
    statementStart: text("statement_start"),
    statementEnd: text("statement_end"),
    openingBalanceMinor: integer("opening_balance_minor"),
    closingBalanceMinor: integer("closing_balance_minor"),
    /** JSON: the deterministic validation report. */
    validation: text("validation"),
    validationPassed: integer("validation_passed", { mode: "boolean" }),
    parserNotes: text("parser_notes"),
    createdAt: text("created_at").notNull().default(now),
    committedAt: text("committed_at"),
  },
  (t) => [index("imports_account").on(t.accountId)],
);

export const stagedTransactions = sqliteTable(
  "staged_transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    importId: integer("import_id")
      .notNull()
      .references(() => imports.id, { onDelete: "cascade" }),
    rowIndex: integer("row_index").notNull(),
    date: text("date").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    description: text("description").notNull(),
    balanceAfterMinor: integer("balance_after_minor"),
    /** 1-based line in the source text the row came from (CSV/XLSX), for verification. */
    sourceLine: integer("source_line"),
    /** As printed on the statement, when it says which card or cardholder the row is for. */
    cardLast4: text("card_last4"),
    cardholder: text("cardholder"),
    /** Whose transaction it is; NULL = joint. */
    personId: integer("person_id").references(() => people.id),
    /** An identical transaction already exists in the account. */
    isDuplicate: integer("is_duplicate", { mode: "boolean" }).notNull().default(false),
    include: integer("include", { mode: "boolean" }).notNull().default(true),
    // What will be saved for this row on commit. Filled by rules, then Claude's suggestions, and
    // changed by you in review. Rules win over Claude; your edits (edited_fields) win over both.
    /** The category to save (from a rule, Claude, or you). */
    suggestedCategoryId: integer("suggested_category_id").references(() => categories.id),
    /** Display description to save (transactions.merchant); NULL shows the statement text. */
    merchant: text("merchant"),
    notes: text("notes"),
    propertyId: integer("property_id").references(() => properties.id),
    /** An existing transaction in another account that this row is the other side of; linked on commit. */
    linkTransactionId: integer("link_transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    /** The rule that matched this row; the fields it sets are fixed unless you change them. */
    ruleId: integer("rule_id").references(() => rules.id, { onDelete: "set null" }),
    /** Claude's explanation of its suggestion, and how sure it is ('high' | 'medium' | 'low'). */
    suggestionReason: text("suggestion_reason"),
    suggestionConfidence: text("suggestion_confidence", { enum: ["high", "medium", "low"] }),
    /** Claude couldn't tell (e.g. an e-transfer that may be to yourself or to someone else). */
    needsInput: integer("needs_input", { mode: "boolean" }).notNull().default(false),
    /** JSON list of fields you changed in review: 'category', 'merchant', 'person', 'property', 'notes', 'link'. */
    editedFields: text("edited_fields"),
  },
  (t) => [index("staged_import").on(t.importId)],
);

export const transactions = sqliteTable(
  "transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    importId: integer("import_id").references(() => imports.id),
    date: text("date").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    /** Denormalized from the account, so SQL reports don't need a join. */
    currency: text("currency", { enum: CURRENCIES }).notNull(),
    descriptionRaw: text("description_raw").notNull(),
    /** Cleaned-up payee name (set by rules, agent or by hand). */
    merchant: text("merchant"),
    categoryId: integer("category_id").references(() => categories.id),
    /** Rental property this transaction belongs to. */
    propertyId: integer("property_id").references(() => properties.id),
    /** Last 4 digits of the card used, when the statement shows it. */
    cardLast4: text("card_last4"),
    /** Whose transaction it is; NULL = joint. */
    personId: integer("person_id").references(() => people.id),
    /** Shared by both legs of a transfer between your own accounts. */
    transferId: text("transfer_id"),
    notes: text("notes"),
    /** account|date|amount|normalized description — used for duplicate detection. */
    fingerprint: text("fingerprint").notNull(),
    createdAt: text("created_at").notNull().default(now),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [
    index("tx_account_date").on(t.accountId, t.date),
    index("tx_date").on(t.date),
    index("tx_category").on(t.categoryId),
    index("tx_fingerprint").on(t.fingerprint),
  ],
);

/**
 * A split: the parts one transaction is divided into (e.g. a mortgage payment into principal and
 * interest). The transaction itself is never changed; its parts must add up to its amount, and when
 * it has parts, reports count the parts instead of it (see the transaction_lines view). Parts are
 * interpretation: they can be replaced, and each change is logged.
 */
export const transactionParts = sqliteTable(
  "transaction_parts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => transactions.id),
    /** Same currency and sign convention as the transaction. */
    amountMinor: integer("amount_minor").notNull(),
    categoryId: integer("category_id").references(() => categories.id),
    propertyId: integer("property_id").references(() => properties.id),
    /** NULL = joint. */
    personId: integer("person_id").references(() => people.id),
    /** Shared with the transaction on the other side, when this part is a transfer. */
    transferId: text("transfer_id"),
    notes: text("notes"),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [index("tx_parts_transaction").on(t.transactionId), index("tx_parts_transfer").on(t.transferId)],
);

/** Trips, projects, events — any user-defined bundle of transactions. */
export const groups = sqliteTable("groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  kind: text("kind", { enum: ["trip", "project", "event", "other"] })
    .notNull()
    .default("trip"),
  startDate: text("start_date"),
  endDate: text("end_date"),
  notes: text("notes"),
  createdAt: text("created_at").notNull().default(now),
});

export const transactionGroups = sqliteTable(
  "transaction_groups",
  {
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    groupId: integer("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.transactionId, t.groupId] })],
);

/** Auto-categorization: applied to new transactions on commit, highest priority first. */
export const rules = sqliteTable("rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  matchType: text("match_type", { enum: ["contains", "equals", "regex"] })
    .notNull()
    .default("contains"),
  /** Matched case-insensitively against description_raw. */
  pattern: text("pattern").notNull(),
  accountId: integer("account_id").references(() => accounts.id),
  /** Only money in ('in') or out ('out'); NULL = either. */
  direction: text("direction", { enum: ["in", "out"] }),
  /** Only amounts in this range, as positive cents regardless of direction; NULL = no limit. */
  amountMinMinor: integer("amount_min_minor"),
  amountMaxMinor: integer("amount_max_minor"),
  // What the rule sets; NULL = leave it alone. A transfer category makes it a one-sided transfer.
  categoryId: integer("category_id").references(() => categories.id),
  setMerchant: text("set_merchant"),
  /** Sets whose transaction it is: a person, or joint when set_joint is 1. */
  setPersonId: integer("set_person_id").references(() => people.id),
  setJoint: integer("set_joint", { mode: "boolean" }).notNull().default(false),
  setPropertyId: integer("set_property_id").references(() => properties.id),
  setNotes: text("set_notes"),
  priority: integer("priority").notNull().default(0),
  createdAt: text("created_at").notNull().default(now),
});

/**
 * Recurring charges the user has decided about. Which charges belong to one is worked out from the
 * transactions themselves (src/lib/services/subscriptions.ts): every charge whose description has this
 * key. A charge the app spots but nobody has decided about yet has no row; it's shown as a suggestion.
 */
export const subscriptions = sqliteTable(
  "subscriptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Normalized statement text (subscriptionKey of description_raw): "NETFLIX COM" for "NETFLIX.COM 866-579-7172". */
    key: text("key").notNull(),
    /** What to call it; NULL = the latest charge's description. */
    name: text("name"),
    /** active = a subscription you have; cancelled = you stopped it (kept for history); ignored = not a subscription. */
    status: text("status", { enum: ["active", "cancelled", "ignored"] }).notNull(),
    /** How often it charges; NULL = worked out from the charges. */
    cadence: text("cadence", { enum: ["weekly", "biweekly", "monthly", "quarterly", "yearly"] }),
    notes: text("notes"),
    createdAt: text("created_at").notNull().default(now),
    updatedAt: text("updated_at").notNull().default(now),
  },
  (t) => [uniqueIndex("subscriptions_key_unique").on(t.key)],
);

export const properties = sqliteTable("properties", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  address: text("address"),
  currency: text("currency", { enum: CURRENCIES }).notNull(),
  notes: text("notes"),
});

/**
 * Known end-of-day balance of an account on a date (from a statement, or entered by hand,
 * e.g. a home valuation). Balance on day D = latest snapshot on/before D + transactions after it.
 */
export const balanceSnapshots = sqliteTable(
  "balance_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    balanceMinor: integer("balance_minor").notNull(),
    source: text("source", { enum: ["statement", "manual", "opening"] }).notNull(),
    importId: integer("import_id").references(() => imports.id),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("snapshot_account_date").on(t.accountId, t.date)],
);

/**
 * Purchases and sales of a market-priced asset. quantity: + bought, - sold (in the account's
 * unit). amount_minor: what was paid (buy) or received (sale), positive, in the account's currency.
 */
export const assetHoldings = sqliteTable("asset_holdings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountId: integer("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  quantity: real("quantity").notNull(),
  amountMinor: integer("amount_minor"),
  notes: text("notes"),
  createdAt: text("created_at").notNull().default(now),
});

/** Daily market price of one troy ounce of a metal, in whole US dollars. */
export const marketPrices = sqliteTable(
  "market_prices",
  {
    symbol: text("symbol", { enum: METALS }).notNull(),
    date: text("date").notNull(),
    priceUsd: integer("price_usd").notNull(),
    /** gold-api.com download, or set by hand (the demo data and tests). */
    source: text("source", { enum: ["gold-api", "manual"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.symbol, t.date] })],
);

/** Daily FX: 1 unit of `base` = `rate` units of `quote` (e.g. USD→CAD 1.38). */
export const fxRates = sqliteTable(
  "fx_rates",
  {
    date: text("date").notNull(),
    base: text("base").notNull(),
    quote: text("quote").notNull(),
    rate: real("rate").notNull(),
    source: text("source").notNull().default("bank_of_canada"),
  },
  (t) => [primaryKey({ columns: [t.date, t.base, t.quote] })],
);

export const budgets = sqliteTable(
  "budgets",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    categoryId: integer("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "cascade" }),
    /** Monthly budget amount, positive number. */
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency", { enum: CURRENCIES }).notNull(),
  },
  (t) => [uniqueIndex("budget_category_currency").on(t.categoryId, t.currency)],
);

/**
 * Every statement or other financial file you gave Claude, copied under data/statements/
 * (<account name>/ or Other/) with a readable name. Statements are kept when staged; other files
 * (receipts, tax slips, statements not imported) when Claude keeps them. One row per distinct file.
 */
export const storedFiles = sqliteTable(
  "stored_files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sha256: text("sha256").notNull(),
    /** Name of the file as you gave it. */
    originalName: text("original_name").notNull(),
    /** Where the copy is, relative to the data folder, e.g. statements/Amex/2025-11-30 amex-nov.pdf */
    path: text("path").notNull(),
    kind: text("kind", { enum: ["csv", "xlsx", "pdf", "other"] }).notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    accountId: integer("account_id").references(() => accounts.id),
    /** Last day the file covers, when known (a statement's period end). */
    periodEnd: text("period_end"),
    note: text("note"),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("stored_files_sha256").on(t.sha256), uniqueIndex("stored_files_path").on(t.path)],
);

/** Every write made through the app or the agent: the change history. Append-only. */
export const auditLog = sqliteTable("audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: text("at").notNull().default(now),
  actor: text("actor", { enum: ["ui", "agent", "system"] }).notNull(),
  action: text("action").notNull(),
  summary: text("summary").notNull(),
  /** JSON: the change that was made. */
  details: text("details"),
  /** No longer written (undo was removed); older entries may still hold their undo steps. */
  undo: text("undo"),
  /** No longer written (undo was removed); true on older entries that were undone. */
  undone: integer("undone", { mode: "boolean" }).notNull().default(false),
});

/**
 * Figures the data check recorded for a closed month, to notice if they later change with no change
 * to the data behind them (a calculation regression). subject: "account:<id>" or "net_worth:USD".
 * inputs: a summary of the raw data the figure comes from. Maintained by src/lib/services/health.ts;
 * these are derived records, so writes to them aren't in the audit log.
 */
export const historyCheckpoints = sqliteTable(
  "history_checkpoints",
  {
    subject: text("subject").notNull(),
    asOf: text("as_of").notNull(),
    valueMinor: integer("value_minor").notNull(),
    inputs: text("inputs").notNull(),
    recordedAt: text("recorded_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.subject, t.asOf] })],
);

/** Results of each run of the data check (src/lib/services/health.ts). */
export const healthRuns = sqliteTable("health_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ranAt: text("ran_at").notNull().default(now),
  /** JSON list of problems found; empty when everything checks out. */
  issues: text("issues").notNull(),
  /** JSON: how much was checked (statements, months, accounts). */
  summary: text("summary").notNull(),
});
