/**
 * MCP server: gives Claude (Claude Code, Claude Desktop) read and write access to the
 * finance database through the same code the web app uses.
 *
 * Register with Claude Code (from the project folder):
 *   claude mcp add finance -- npx tsx src/mcp/server.mts
 * (A project-scoped registration is also checked in as .mcp.json.)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Resolve the project root from this file, so the server works from any working directory.
process.env.FINANCE_ROOT ??= path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { ACCOUNT_TYPES, METALS, METAL_UNITS } = await import("../db/schema");
const { recentAudit } = await import("../lib/audit");
const { ensureFxRates, updateFxRates } = await import("../lib/fx");
const { PARSING_RULES } = await import("../lib/import/rules");
const files = await import("../lib/files");
const pipeline = await import("../lib/import/pipeline");
const review = await import("../lib/import/review");
const { ParsedStatement } = await import("../lib/import/types");
const { toMinor } = await import("../lib/money");
const accounts = await import("../lib/services/accounts");
const assets = await import("../lib/services/assets");
const { ensureMetalPrices, updateMetalPrices } = await import("../lib/metals");
const catalog = await import("../lib/services/catalog");
const people = await import("../lib/services/people");
const reports = await import("../lib/services/reports");
const rules = await import("../lib/services/rules");
const subs = await import("../lib/services/subscriptions");
const health = await import("../lib/services/health");
const tx = await import("../lib/services/transactions");
const splits = await import("../lib/services/splits");
const { CONVENTIONS, runReadOnlyQuery, schemaDescription } = await import("./query");

const INSTRUCTIONS = `Personal finance database (CAD and USD accounts in Canada and the US).

${CONVENTIONS}

How to work:
- For questions, call get_schema once, then query_sql (read-only). Prefer one well-built SQL query over many tool calls.
  The report tools (net_worth, cashflow, spending_by_category, group_totals, budget_status) give ready-made answers.
- Every write is logged in the change history (recent_changes). There is no undo: check before you write, and fix a mistake
  with a new, forward change (e.g. recategorize again, unlink a transfer), telling the user what you changed and why.
- Before a bulk change, run it with dry_run: true and show the user what will change.
- Keep every file the user gives you: stage_statement keeps the statements it stages; keep_file keeps anything else (a file
  you won't import, a receipt, a tax slip). Copies go in data/statements/ and show on the app's Files page.
- Importing a statement: list_accounts → read_statement_file (CSV/Excel; read PDFs directly) → stage_statement with your parsed rows →
  show the user the validation report → import_context → suggest_import_rows for every row → tell the user to review it in the
  app (/import/<id>) → commit_import only after the user says they've reviewed it. Never commit an import that failed validation
  unless the user explicitly says to after seeing why. Never commit just because suggestions are done: the user checks every row.
- Suggesting values for staged rows (category, description, who, property, notes, transfer link), using import_context:
  - Rules are the user's decisions and already applied; "fixed" fields (by a rule or by the user) can't be changed. Use rules
    as examples of how the user thinks, and history (how similar transactions were handled before) as the strongest signal.
  - Transfers between the user's own accounts are neither income nor spending. If a transfer_candidate is clearly the other
    side, set link_transaction_id (a candidate marked one_sided is an earlier transfer still waiting for this side). If it's a
    transfer whose other side isn't in the app yet (e.g. a card payment from chequing before the card statement is imported),
    use a transfer category (Transfers › Credit Card Payment, Internal Transfer, Currency Exchange, Loan Payment).
  - When you can't tell, say so: needs_input true and a reason that asks the question (e.g. an e-transfer that could be to the
    user's own account or a payment to someone). Don't guess on those.
  - Every suggestion has a short, specific reason ("Same amount left TD Chequing 2 days earlier"; "Categorized as Groceries
    the last 14 times") and a confidence. Leave fields you have no view on out.
  - When the user corrects something in a way that will recur, offer to save it as a rule (create_rule).
- People: transactions and accounts belong to a person (list_people) or are joint. One account per statement: a credit card
  with two cardholders is one account with two cards (list_accounts shows each account's cards). Fill card_last4 / cardholder
  on rows when the statement shows them, and the app tags each row with its card and person. If stage_statement reports
  unmatched cards or cardholders, tell the user; with their OK add the card (add_card, with its cardholder) or set the
  person's statement names (set_person_aliases), then rematch_import.
- Gold, silver and other metals held physically: one account per holding (add_metal_holding, with what's held now), tracked
  from the day it's added at that day's market price x quantity x purity, then daily; there's no earlier history. Record later purchases and sales with record_metal_trade, not set_balance. The bank withdrawal
  that paid for it is a transfer (e.g. Transfers › Internal Transfer), not spending. A car or house: an asset account
  (vehicle / property) whose value the user updates now and then with set_balance.
- Data checks: check_data_health re-checks every imported statement against the transactions, past month-end figures
  against what was recorded, and data consistency. Run it after a bulk change or an import, and when a figure looks off.
  Problems it reports are facts to explain to the user, never to hide: find the cause (a duplicate, a missing or changed
  transaction) and propose a fix. Accepting changed past figures is the user's decision, made on the app's Data checks page.
- Subscriptions (the app's Subscriptions page): recurring charges, grouped by a key made from the statement text. The app
  suggests charges that repeat on a schedule; the user decides. list_subscriptions shows them; set_subscription records a
  decision (active / cancelled / ignored) when the user tells you, e.g. "I cancelled Netflix" or "that's not a subscription".
  The charges stay ordinary transactions: categorize and budget them as usual.
- Rental property: tag its income and expenses with property_id (update_transactions). If one is for a particular unit,
  say so in the notes (e.g. "Unit 2"); detailed bookkeeping happens outside this app.
- Splits: when one transaction is several things (a mortgage payment that is principal and interest, a store receipt
  that is groceries and household), split it with split_transaction, with the user's OK. The parts must add up to the
  transaction's amount; the transaction itself never changes. A part can be the transfer side: for a mortgage payment,
  link the principal part to the mortgage account's payment (transfer_to) and categorize the interest part (tagged to the
  property for a rental). link_transfer refuses two different amounts in one currency; split instead.`;

const server = new McpServer({ name: "personal-finance", version: "0.1.0" }, { instructions: INSTRUCTIONS });

type Shape = z.ZodRawShape;

/** Registers a tool whose handler returns plain data; results and errors become JSON text. */
function tool<S extends Shape>(
  name: string,
  description: string,
  shape: S,
  handler: (args: z.infer<z.ZodObject<S>>) => unknown | Promise<unknown>,
  opts: { readOnly?: boolean; destructive?: boolean } = {},
) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: shape,
      annotations: { readOnlyHint: !!opts.readOnly, destructiveHint: !!opts.destructive },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (async (args: any) => {
      try {
        await Promise.all([ensureFxRates(), ensureMetalPrices()]);
        const result = await handler(args);
        return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { ok: true }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }] };
      }
    }) as never,
  );
}

const currency = z
  .enum(["USD", "CAD"])
  .default("USD")
  .describe("Currency to report in (the user reads totals in USD unless they ask for CAD); other-currency amounts are converted at the rate on each transaction's date");
const categoryRef = z.union([z.number().int(), z.string()]).describe('Category id, name ("Coffee"), or path ("Food > Coffee")');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD");
const personRef = z.string().describe('A person\'s name (see list_people), or "joint"');
const personFilter = z
  .string()
  .optional()
  .describe('Only this person\'s transactions (a name), or "joint" for shared ones; omit for everyone');
/** A report filter: undefined = everyone, "joint", or a person id. */
const toPersonFilter = (ref: string | undefined) => (ref === undefined ? undefined : (people.resolvePerson(ref) ?? "joint"));

// ---------------- Read ----------------

tool("get_schema", "Database conventions and table definitions. Read this before writing SQL.", {}, () => schemaDescription(), {
  readOnly: true,
});

tool(
  "query_sql",
  "Run one read-only SQL query (SELECT or WITH). Amounts are integer cents. Use to_ccy(amount_minor, currency, 'CAD'|'USD', date) to convert. Returns up to 2000 rows.",
  { sql: z.string(), params: z.array(z.union([z.string(), z.number(), z.null()])).optional() },
  ({ sql, params }) => runReadOnlyQuery(sql, params ?? []),
  { readOnly: true },
);

tool(
  "list_accounts",
  "All accounts with their balance (cents, owner's sign convention) on a date, natively and converted.",
  { date: date.optional(), currency, include_archived: z.boolean().default(false) },
  (a) => accounts.listAccounts({ date: a.date, displayCurrency: a.currency, includeArchived: a.include_archived }),
  { readOnly: true },
);

tool("list_categories", "All categories with ids and kinds.", {}, () => catalog.listCategories(), { readOnly: true });
tool(
  "list_people",
  "Household members. Transactions and accounts belong to one of them, or are joint (person_id NULL). aliases = names as printed on statements.",
  {},
  () => people.listPeople(),
  { readOnly: true },
);
tool("list_groups", "Trips, projects and events, with transaction counts and dates.", {}, () => catalog.listGroups(), { readOnly: true });
tool(
  "list_properties",
  "Rental properties.",
  {},
  () => catalog.listProperties(),
  { readOnly: true },
);
tool(
  "property_pnl",
  "Income and expenses tagged to each rental property, with a per-category breakdown, in the property's currency.",
  { from: date.optional(), to: date.optional(), property_id: z.number().int().optional() },
  (a) => catalog.propertyPnL({ from: a.from, to: a.to, propertyId: a.property_id }),
  { readOnly: true },
);

tool(
  "net_worth",
  "Assets, liabilities and net worth now (or on a date), plus month-end history.",
  { currency, date: date.optional(), history_months: z.number().int().min(0).max(120).default(12) },
  (a) => ({
    current: reports.netWorth({ currency: a.currency, date: a.date }),
    history: a.history_months ? reports.netWorthHistory({ currency: a.currency, months: a.history_months }) : [],
  }),
  { readOnly: true },
);

tool(
  "cashflow",
  "Income and spending per month (transfers excluded). Optionally only one person's or only joint transactions.",
  { currency, months: z.number().int().min(1).max(120).default(12), person: personFilter },
  (a) => reports.cashflowByMonth({ ...a, person: toPersonFilter(a.person) }),
  { readOnly: true },
);

tool(
  "spending_by_category",
  "Spending per top-level category between two dates (positive = spent). Optionally only one person's or only joint transactions.",
  { currency, from: date, to: date, person: personFilter },
  (a) => reports.spendingByCategory({ ...a, person: toPersonFilter(a.person) }),
  { readOnly: true },
);

tool(
  "budget_status",
  "Monthly budgets versus actual spending for a month, every budget converted into `currency` (set_minor/set_currency is the budget as the user set it).",
  { month: z.string().regex(/^\d{4}-\d{2}$/), currency },
  (a) => reports.budgetStatus(a),
  { readOnly: true },
);

tool(
  "group_totals",
  "Total net cost of trips/projects (all currencies converted).",
  { currency, group_ids: z.array(z.number().int()).optional() },
  (a) => reports.groupTotals({ currency: a.currency, groupIds: a.group_ids }),
  { readOnly: true },
);

tool(
  "find_transfer_candidates",
  "Suggests pairs of transactions that look like money moving between your own accounts (e.g. credit card payments).",
  { days: z.number().int().default(4) },
  (a) => tx.findTransferCandidates(a.days),
  { readOnly: true },
);

tool("list_imports", "Recent statement imports and their status.", {}, () => pipeline.listImports(50), { readOnly: true });
tool("get_import", "A staged or committed import: validation report and rows.", { import_id: z.number().int() }, (a) => pipeline.getImport(a.import_id), {
  readOnly: true,
});
tool("recent_changes", "The change history (audit log): recent writes by the user (ui) and Claude (agent), newest first, with their details.", { limit: z.number().int().default(30) }, (a) =>
  recentAudit(a.limit),
  { readOnly: true },
);

// ---------------- Import ----------------

tool(
  "keep_file",
  `Keeps a copy of a file the user gave you in the app's data folder (data/statements/<account name>/ or Other/, with a readable
name), listed on the app's Files page. stage_statement already keeps the statements it stages: use this for every other file
the user hands you (a statement you won't or can't import, a receipt, a tax slip, a statement for an account not in the app).
Keeping the same file twice does nothing.`,
  {
    path: z.string().describe("Absolute path to the file on this computer"),
    account_id: z.number().int().optional().describe("The account it belongs to, if one; otherwise it goes in Other/"),
    period_end: z.string().optional().describe("Last day it covers (YYYY-MM-DD), e.g. a statement's end date; used in its name"),
    note: z.string().optional().describe("What it is, e.g. 'T4 2025 Sam' or 'Not imported: duplicate of the CSV'"),
  },
  (a) => files.keepFileFromPath(a.path, { accountId: a.account_id, periodEnd: a.period_end, note: a.note }, "agent"),
);

tool(
  "read_statement_file",
  "Reads a CSV or Excel statement as numbered lines (L1, L2, ...) exactly as the validator will see them. For PDFs, read the file directly instead.",
  { path: z.string().describe("Absolute path to the file on this computer") },
  (a) => pipeline.readFileForParsing(a.path),
  { readOnly: true },
);

tool(
  "stage_statement",
  `Stages transactions you parsed from a statement file. The app re-checks them deterministically against the file (amounts present in their rows, no rows missed, balances reconcile) and flags duplicates of existing transactions. Nothing is saved to the ledger until commit_import.\n\n${PARSING_RULES}`,
  {
    account_id: z.number().int(),
    path: z.string().describe("Absolute path to the original statement file"),
    parsed: ParsedStatement,
  },
  (a) => {
    const res = pipeline.importFromAgent(a.account_id, a.path, a.parsed);
    return {
      ...res,
      next: res.validation.passed
        ? "Show the user the summary, then import_context and suggest_import_rows. The user reviews every row before commit_import."
        : "Validation failed: fix the parse and stage again, or discard_import.",
    };
  },
);

tool("commit_import", "Moves a staged import into the ledger. Refuses imports that failed validation unless force is true.", {
  import_id: z.number().int(),
  force: z.boolean().default(false),
}, (a) => pipeline.commitImport(a.import_id, "agent", { force: a.force }));

tool(
  "rematch_import",
  "Re-runs card, cardholder and person matching on a staged import (after adding a card, or a person's statement names).",
  { import_id: z.number().int() },
  (a) => pipeline.routeStagedRows(a.import_id),
);

tool("discard_import", "Discards a staged import.", { import_id: z.number().int() }, (a) => pipeline.discardImport(a.import_id, "agent"));

tool(
  "import_context",
  "For each row of a staged import still to be imported: its current values, which fields are fixed (by a rule or by the user), how similar transactions were handled before, and saved transactions in other accounts that could be its other side as a transfer. Use it before suggest_import_rows.",
  { import_id: z.number().int() },
  (a) => review.importContext(a.import_id),
  { readOnly: true },
);

tool(
  "suggest_import_rows",
  "Saves your suggestions on staged rows for the user to review. Fields fixed by a rule or by the user are skipped and listed in the result. Omit a field to leave it alone; null clears it.",
  {
    import_id: z.number().int(),
    rows: z.array(
      z.object({
        staged_id: z.number().int(),
        category: categoryRef.nullable().optional(),
        merchant: z.string().nullable().optional().describe("Display description; null keeps the statement text"),
        person: personRef.optional(),
        property_id: z.number().int().nullable().optional(),
        notes: z.string().nullable().optional(),
        link_transaction_id: z.number().int().nullable().optional().describe("A saved transaction in another account that is the other side of this transfer"),
        confidence: z.enum(["high", "medium", "low"]),
        reason: z.string().min(3).describe("Short and specific: why you suggest this"),
        needs_input: z.boolean().default(false).describe("True when you can't tell and the user has to decide; ask the question in reason"),
      }),
    ),
  },
  (a) =>
    review.suggestStagedRows(
      a.import_id,
      a.rows.map((r) => ({
        stagedId: r.staged_id,
        categoryId: r.category === undefined ? undefined : r.category === null ? null : catalog.resolveCategory(r.category).id,
        merchant: r.merchant,
        personId: r.person === undefined ? undefined : people.resolvePerson(r.person),
        propertyId: r.property_id,
        notes: r.notes,
        linkTransactionId: r.link_transaction_id,
        confidence: r.confidence,
        reason: r.reason,
        needsInput: r.needs_input,
      })),
    ),
);

tool(
  "set_staged_rows_included",
  "Includes or excludes specific staged rows (e.g. a false duplicate flag) before commit.",
  { import_id: z.number().int(), staged_ids: z.array(z.number().int()), include: z.boolean() },
  (a) => pipeline.setStagedIncluded(a.import_id, a.staged_ids, a.include),
);

// ---------------- Write ----------------

tool(
  "create_account",
  "Creates an account. starting_balance uses the owner's sign convention (debt negative).",
  {
    name: z.string(),
    institution: z.string().optional(),
    type: z.enum(ACCOUNT_TYPES),
    currency: z.enum(["CAD", "USD"]),
    country: z.enum(["CA", "US"]),
    mask: z.string().optional().describe("Last 4 digits of the account number (for cards, use add_card for each physical card)"),
    owner: personRef.optional().describe('Whose account: a person\'s name, or "joint" (default)'),
    starting_balance: z.number().optional(),
    starting_date: date.optional(),
  },
  (a) =>
    accounts.createAccount(
      {
        name: a.name,
        institution: a.institution,
        type: a.type,
        currency: a.currency,
        country: a.country,
        mask: a.mask,
        ownerPersonId: people.resolvePerson(a.owner),
        startingBalanceMinor: a.starting_balance == null ? null : toMinor(a.starting_balance),
        startingDate: a.starting_date,
      },
      "agent",
    ),
);

tool(
  "update_account",
  "Changes an account's name, institution, last 4 digits or owner.",
  {
    account_id: z.number().int(),
    name: z.string().optional(),
    institution: z.string().nullable().optional(),
    mask: z.string().nullable().optional(),
    owner: personRef.optional(),
  },
  (a) =>
    accounts.updateAccount(
      a.account_id,
      {
        name: a.name,
        institution: a.institution,
        mask: a.mask,
        ownerPersonId: a.owner === undefined ? undefined : people.resolvePerson(a.owner),
      },
      "agent",
    ),
);

tool(
  "add_card",
  "Adds a physical card (last 4 digits) to an account with its cardholder, e.g. a second cardholder's card on a credit card. If the card exists, changes its cardholder.",
  { account_id: z.number().int(), last4: z.string(), cardholder: personRef.optional().describe('Default: no particular person ("joint")') },
  (a) => accounts.addCard(a.account_id, a.last4, people.resolvePerson(a.cardholder), "agent"),
);

tool("remove_card", "Removes a card from an account (its past transactions keep their card digits).", { card_id: z.number().int() }, (a) =>
  accounts.removeCard(a.card_id, "agent"),
);

tool(
  "create_person",
  "Adds a household member.",
  { name: z.string(), aliases: z.string().optional().describe("Comma-separated names as printed on statements") },
  (a) => people.createPerson(a.name, a.aliases ?? null, "agent"),
);

tool(
  "set_person_aliases",
  "Sets the names a person appears under on statements (comma-separated, e.g. their full name), used to match cardholders on import.",
  { person: personRef, aliases: z.string() },
  (a) => {
    const id = people.resolvePerson(a.person);
    if (id == null) throw new Error("Name a person, not joint");
    return people.setPersonAliases(id, a.aliases, "agent");
  },
);

tool(
  "add_metal_holding",
  "Adds physical gold, silver, platinum or palladium as an asset account, holding `quantity` from today. Tracking starts today at today's market price (gold-api.com, whole USD per troy ounce, converted to the account's currency) x quantity x purity, and follows the price daily after; no earlier history.",
  {
    name: z.string().describe('e.g. "Gold coins" or "Sam\'s jewellery"'),
    metal: z.enum(METALS).describe("XAU gold, XAG silver, XPT platinum, XPD palladium"),
    unit: z.enum(METAL_UNITS),
    purity: z.number().gt(0).max(1).nullable().default(null).describe("Share of pure metal: 0.75 for 18k, 0.9167 for 22k, 0.925 sterling; null for bullion"),
    quantity: z.number().positive().describe("How much is held now, in unit"),
    paid: z.number().nonnegative().optional().describe("What it cost in total, in the account's currency (for gain/loss)"),
    currency: z.enum(["CAD", "USD"]).default("CAD"),
    country: z.enum(["CA", "US"]).default("CA"),
    owner: personRef.optional().describe('Whose it is: a person\'s name, or "joint" (default)'),
  },
  async (a) => {
    const account = accounts.createAccount(
      {
        name: a.name,
        type: "other_asset",
        currency: a.currency,
        country: a.country,
        ownerPersonId: people.resolvePerson(a.owner),
        metal: { symbol: a.metal, unit: a.unit, purity: a.purity },
        firstHolding: { quantity: a.quantity, amountMinor: a.paid == null ? null : toMinor(a.paid) },
      },
      "agent",
    );
    await updateMetalPrices().catch(() => undefined);
    return assets.assetSummary(account.id);
  },
);

tool(
  "record_metal_trade",
  "Records buying (quantity > 0) or selling (quantity < 0) metal in a metal holding account, in the account's unit, dated on or after the day the holding was added. amount: what was paid or received, positive.",
  {
    account_id: z.number().int(),
    date,
    quantity: z.number().refine((q) => q !== 0, "must not be 0"),
    amount: z.number().nonnegative().optional(),
    notes: z.string().optional(),
  },
  (a) => {
    assets.recordHolding(a.account_id, { date: a.date, quantity: a.quantity, amountMinor: a.amount == null ? null : toMinor(a.amount), notes: a.notes }, "agent");
    return assets.assetSummary(a.account_id);
  },
);

tool(
  "delete_metal_trade",
  "Removes a purchase or sale recorded by mistake (ids from metal_holding).",
  { holding_id: z.number().int() },
  (a) => assets.deleteHolding(a.holding_id, "agent"),
  { destructive: true },
);

tool(
  "set_balance",
  "Records a known balance for an account on a date (e.g. a home or car valuation, or a loan balance). Owner's sign convention. Not for metal holdings (use record_metal_trade).",
  { account_id: z.number().int(), date, balance: z.number() },
  (a) => accounts.setBalanceSnapshot(a.account_id, a.date, toMinor(a.balance), "manual", "agent"),
);

tool(
  "metal_holding",
  "A metal holding's value on a date (default today): quantity, purity, price used, cost (average cost), gain, and every purchase and sale.",
  { account_id: z.number().int(), date: date.optional() },
  (a) => assets.assetSummary(a.account_id, a.date),
  { readOnly: true },
);

tool(
  "update_transactions",
  "Sets category, display description (merchant), notes, rental property and/or person (whose transaction it is) on specific transactions. The statement text (description_raw) is never changed. property_id null clears it.",
  {
    ids: z.array(z.number().int()).min(1),
    category: categoryRef.nullable().optional(),
    merchant: z
      .string()
      .nullable()
      .optional()
      .describe('Display description shown instead of the statement text; null or "" shows the statement text again'),
    notes: z.string().nullable().optional().describe("Free-form notes, any length; replaces existing notes"),
    property_id: z.number().int().nullable().optional(),
    person: personRef.optional(),
  },
  (a) =>
    tx.updateTransactions(
      a.ids,
      {
        categoryId: a.category === undefined ? undefined : a.category === null ? null : catalog.resolveCategory(a.category).id,
        merchant: a.merchant,
        notes: a.notes,
        propertyId: a.property_id,
        personId: a.person === undefined ? undefined : people.resolvePerson(a.person),
      },
      "agent",
    ),
);

tool(
  "bulk_categorize",
  "Categorizes every transaction whose description matches a pattern. Defaults to a dry run that only shows the matches. create_rule also applies it to future imports.",
  {
    pattern: z.string(),
    match_type: z.enum(["contains", "equals", "regex"]).default("contains"),
    category: categoryRef,
    account_id: z.number().int().optional(),
    only_uncategorized: z.boolean().default(false),
    set_merchant: z.string().optional(),
    create_rule: z.boolean().default(false),
    dry_run: z.boolean().default(true),
  },
  (a) =>
    tx.bulkCategorize(
      {
        pattern: a.pattern,
        matchType: a.match_type,
        categoryId: catalog.resolveCategory(a.category).id,
        accountId: a.account_id,
        onlyUncategorized: a.only_uncategorized,
        setMerchant: a.set_merchant,
        createRule: a.create_rule,
        dryRun: a.dry_run,
      },
      "agent",
    ),
  { destructive: true },
);

tool("list_rules", "The user's rules: what each matches and what it sets.", {}, () => rules.listRules().map((r) => ({ ...r, rule: rules.describeRule(r) })), {
  readOnly: true,
});

tool(
  "create_rule",
  "Saves a rule: transactions matching it always get what it sets, on every import. Only with the user's OK. Set at least one of category, set_merchant, set_person, set_property_id, set_notes. A transfer category makes matches one-sided transfers.",
  {
    pattern: z.string().describe("Text matched against the statement description, any case"),
    match_type: z.enum(["contains", "equals", "regex"]).default("contains"),
    account_id: z.number().int().optional(),
    direction: z.enum(["in", "out"]).optional(),
    amount_min: z.number().nonnegative().optional().describe("Dollars, positive whatever the direction"),
    amount_max: z.number().nonnegative().optional(),
    category: categoryRef.optional(),
    set_merchant: z.string().optional(),
    set_person: personRef.optional(),
    set_property_id: z.number().int().optional(),
    set_notes: z.string().optional(),
    existing: z.enum(["all", "uncategorized", "none"]).default("none").describe("Also apply it to saved transactions that match"),
  },
  (a) => {
    const person = a.set_person === undefined ? undefined : people.resolvePerson(a.set_person);
    return tx.createAndApplyRule(
      {
        pattern: a.pattern,
        matchType: a.match_type,
        accountId: a.account_id,
        direction: a.direction,
        amountMinMinor: a.amount_min == null ? null : toMinor(a.amount_min),
        amountMaxMinor: a.amount_max == null ? null : toMinor(a.amount_max),
        categoryId: a.category === undefined ? null : catalog.resolveCategory(a.category).id,
        setMerchant: a.set_merchant,
        setPerson: person === undefined ? null : person === null ? "joint" : person,
        setPropertyId: a.set_property_id,
        setNotes: a.set_notes,
      },
      a.existing,
      "agent",
    );
  },
);

tool("delete_rule", "Deletes a rule (only with the user's OK).", { rule_id: z.number().int() }, (a) => rules.deleteRule(a.rule_id, "agent"), {
  destructive: true,
});

tool("link_transfer", "Marks an outflow and an inflow as one transfer between your own accounts, so reports ignore it.", {
  out_transaction_id: z.number().int(),
  in_transaction_id: z.number().int(),
}, (a) => ({ transfer_id: tx.linkTransfer(a.out_transaction_id, a.in_transaction_id, "agent") }));

tool(
  "split_transaction",
  "Splits a transaction into parts, each with its own category, property, person and notes, replacing any split it had (and unlinking transfers its old parts had). The parts must add up to the transaction's amount (same sign convention). An empty list removes the split. Only with the user's OK.",
  {
    transaction_id: z.number().int(),
    parts: z
      .array(
        z.object({
          amount: z.number().describe("In the transaction's currency, e.g. -400.00; signs as on the transaction"),
          category: categoryRef.nullable().optional(),
          property_id: z.number().int().nullable().optional(),
          person: personRef.optional().describe("Defaults to the transaction's person"),
          notes: z.string().nullable().optional(),
          transfer_to: z
            .number()
            .int()
            .nullable()
            .optional()
            .describe("A whole transaction in another account that is the other side of this part (e.g. the mortgage account's payment). Same currency: same amount, opposite sign"),
        }),
      )
      .refine((p) => p.length !== 1, "A split needs at least two parts"),
  },
  (a) =>
    splits.setTransactionParts(
      a.transaction_id,
      a.parts.map((p) => ({
        amountMinor: toMinor(p.amount),
        categoryId: p.category == null ? null : catalog.resolveCategory(p.category).id,
        propertyId: p.property_id ?? null,
        personId: p.person === undefined ? undefined : people.resolvePerson(p.person),
        notes: p.notes ?? null,
        transferTo: p.transfer_to ?? null,
      })),
      "agent",
    ),
);

tool("create_category", "Creates a category (child categories inherit the parent's kind).", {
  name: z.string(),
  parent: categoryRef.optional(),
  kind: z.enum(["income", "expense", "transfer"]).optional(),
}, (a) => ({ id: catalog.createCategory({ name: a.name, parentId: a.parent == null ? null : catalog.resolveCategory(a.parent).id, kind: a.kind }, "agent") }));

tool("create_group", "Creates a trip, project or event to group transactions.", {
  name: z.string(),
  kind: z.enum(["trip", "project", "event", "other"]).default("trip"),
  start_date: date.optional(),
  end_date: date.optional(),
  notes: z.string().optional(),
}, (a) => ({ id: catalog.createGroup({ name: a.name, kind: a.kind, startDate: a.start_date, endDate: a.end_date, notes: a.notes }, "agent") }));

tool("add_to_group", "Adds transactions to a trip/project.", { group_id: z.number().int(), transaction_ids: z.array(z.number().int()).min(1) }, (a) =>
  tx.addToGroup(a.group_id, a.transaction_ids, "agent"),
);

tool("remove_from_group", "Removes transactions from a trip/project.", { group_id: z.number().int(), transaction_ids: z.array(z.number().int()).min(1) }, (a) =>
  tx.removeFromGroup(a.group_id, a.transaction_ids, "agent"),
);

tool("create_property", "Creates a rental property.", {
  name: z.string(),
  address: z.string().optional(),
  currency: z.enum(["CAD", "USD"]),
}, (a) => ({ id: catalog.createProperty(a, "agent") }));

tool("add_transaction", "Adds a transaction by hand (e.g. cash). Amount uses the owner's sign convention.", {
  account_id: z.number().int(),
  date,
  amount: z.number(),
  description: z.string(),
  category: categoryRef.optional(),
  notes: z.string().optional(),
  person: personRef.optional().describe("Defaults to the card's holder, else the account's owner"),
  card_last4: z.string().optional().describe("Which card was used, on accounts with several cards"),
}, (a) => ({
  id: tx.createManualTransaction(
    {
      accountId: a.account_id,
      date: a.date,
      amountMinor: toMinor(a.amount),
      description: a.description,
      categoryId: a.category == null ? null : catalog.resolveCategory(a.category).id,
      notes: a.notes,
      personId: a.person === undefined ? undefined : people.resolvePerson(a.person),
      cardLast4: a.card_last4,
    },
    "agent",
  ),
}));

tool("set_budget", "Sets a category's monthly budget (0 removes it). A category has one budget: setting it in one currency replaces one set in the other.", { category: categoryRef, amount: z.number().min(0), currency: z.enum(["CAD", "USD"]) }, (a) =>
  catalog.setBudget(catalog.resolveCategory(a.category).id, toMinor(a.amount), a.currency, "agent"),
);

tool(
  "check_data_health",
  "Runs the data check now: every imported statement still adds up (opening + transactions = closing) and its closing balance is still recorded; closed months' account balances and net worth haven't changed without a change to their data (a calculation regression); transfers have both sides, amounts are whole cents in the account's currency, no broken references, history protection in place. Returns the problems found (empty = all good).",
  {},
  () => health.runHealthCheck(),
);

tool(
  "list_subscriptions",
  "Subscriptions and other recurring charges: active (the user has it), suggested (repeats on a schedule, not decided yet), cancelled, ignored. Each with its key, cadence, latest amount, last and next charge date, and monthly cost in `currency`; plus monthly and yearly totals of active ones.",
  { currency },
  (a) => {
    const r = subs.listSubscriptions(a);
    const slim = (v: (typeof r.active)[number]) => ({ ...v, charges: v.charges.length, recent_charges: v.charges.slice(0, 3) });
    return { ...r, active: r.active.map(slim), suggested: r.suggested.map(slim), cancelled: r.cancelled.map(slim), ignored: r.ignored.map(slim) };
  },
  { readOnly: true },
);

tool(
  "set_subscription",
  "Records the user's decision about a recurring charge, by its key (from list_subscriptions) or any of its statement texts: active (a subscription they have), cancelled (they stopped it; history is kept), ignored (not a subscription), or clear (forget the decision). Optionally a display name and a cadence (for one the app can't work out, e.g. a yearly charge seen once).",
  {
    key: z.string().min(1),
    status: z.enum(["active", "cancelled", "ignored", "clear"]),
    name: z.string().optional(),
    cadence: z.enum(["weekly", "biweekly", "monthly", "quarterly", "yearly"]).optional(),
    notes: z.string().optional(),
  },
  (a) => subs.setSubscription(a, "agent"),
);

tool("update_fx_rates", "Downloads the latest USD/CAD daily rates from the Bank of Canada now. Rarely needed: rates also update automatically every few hours.", {}, () => updateFxRates());

// ---------------- Prompt ----------------

server.registerPrompt(
  "import_statement",
  { description: "Import a bank, card or loan statement file into the ledger", argsSchema: { path: z.string() } },
  ({ path: filePath }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Import the statement at ${filePath}.
1. list_accounts and pick the matching account (ask me if unsure; offer create_account if it doesn't exist).
2. CSV/Excel: read_statement_file. PDF: read the file directly.
3. Parse it following these rules, then stage_statement:
${PARSING_RULES}
4. Show me the validation checks, row count, duplicates and date range. If a check failed, fix your parse and stage again (discard the bad import).
   If you can't stage it at all (no matching account, not a statement), keep_file it so the copy is still kept.
5. import_context, then suggest_import_rows for every row: category, description, who, property, notes, and transfer links or
   transfer categories, each with a reason and confidence. Mark anything you can't tell as needs_input.
6. Tell me how many rows need my input, and that I can review every row oldest-first at /import/<id> in the app.
7. Commit only after I say I've reviewed it.`,
        },
      },
    ],
  }),
);

await ensureFxRates();
await server.connect(new StdioServerTransport());
