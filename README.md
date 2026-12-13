# Personal finance

Built for cross-border households with money in both the US and Canada: everyday banking in one country, accounts, cards, a mortgage or a rental property in the other. The app puts all of it in one place, totalled in US dollars by default or Canadian dollars at the flip of a switch.

A local, AI-first personal finance app. You download statements (CSV, Excel, PDF) from your banks, cards and lenders; Claude turns them into transactions; the app checks them against the file before anything is saved. Canadian and US accounts in CAD and USD. Totals across every account are shown in US dollars; switch the app to Canadian dollars from the sidebar.

Everything runs on your laptop. Data lives in `data/` (a SQLite file plus a copy of every statement and file you gave Claude) and is git-ignored.

## Run it

```bash
npm install
npm run dev          # http://localhost:3000
```

The app has no login, so it only listens on this computer (`127.0.0.1`); other devices on your network can't open it. Don't remove `-H 127.0.0.1` from the scripts.

To try it with sample data first (kept separately in `.demo-data/`, never your real data):

```bash
npm run demo:seed
npm run demo         # http://localhost:3100
```

## Why Claude Code

Claude Code is the app's AI, and it's used two ways:

- **Reading statements.** Every bank formats its files differently, so instead of a parser per bank, Claude reads the file and the app checks its work (below). A new bank's statement needs no new code.
- **Working with your data.** Through the app's MCP server Claude can answer questions, categorize, make rules, and import, with every change logged.

It runs on your Claude subscription, with no API key. The app itself only downloads exchange rates and metal prices; your data stays on this computer.

## Importing statements

Imports run through Claude Code, so they use your Claude subscription and need no API key. Open Claude Code in this folder and ask, e.g. *"Import ~/Downloads/amex-nov.pdf into my Amex account"*. Claude reads the file and hands its rows to the app's MCP server. The app checks them and leaves the import **staged** on the Import page until you review and commit it.

### What gets checked

Every parse is checked deterministically before it can be committed:

| Check | Catches |
| --- | --- |
| Each amount appears in the row it came from (CSV/Excel) | Mistyped or invented amounts |
| Every row with a date and an amount is either imported or explained | Dropped rows |
| Opening balance + transactions = closing balance | Missing rows, flipped signs (PDFs especially) |
| Running balances follow from the amounts | Out-of-order or wrong rows |
| Dates are valid and inside the statement period, currency matches the account | Wrong year, wrong account |

Rows already in the account (overlapping statements) are flagged as duplicates and skipped. The same file can't be imported twice.

### Your original files

Every statement Claude stages is copied to `data/statements/<account name>/<last day it covers> <original name>`, e.g. `data/statements/Amex Cobalt/2025-11-30 amex-nov.pdf`. Anything else you hand Claude (a statement you won't import, a receipt, a tax slip) goes to `data/statements/Other/` when Claude keeps it. The same file is only kept once. The **Files** page lists them all, and each import has an **Open original** link. Statements imported before this existed stay in `data/files/` and open from their import.

### Reviewing an import

Before anything is saved, each row gets its values (category, description, who, property, notes, and whether it's a transfer) from three places, in this order of precedence:

1. **You.** Whatever you change on the review page stays, whatever rules or Claude say.
2. **Rules** (Categories & rules). A rule is a decision you've made: it matches on description text, and optionally an account, money in or out, and an amount range. It can set the category, a description, who, the property and a note. A transfer category (e.g. Credit Card Payment) makes matches a transfer.
3. **Claude.** For everything rules don't cover, Claude suggests values from how you've handled similar transactions before, with a short reason and how sure it is. When it can't tell, for example an e-transfer that may be to your own account or to someone else, it marks the row **needs your input** instead of guessing.

Transfers between your own accounts are neither income nor spending. If the other side is already saved (e.g. the chequing payment to your Visa), the row is linked to it. If it isn't yet, the row gets a transfer category; when the other statement arrives later, its row is offered as the other side.

The review page lists every row oldest first, so you can go through the period in the order it happened. Same-day rows keep the order they happened in. Change anything per row and press Save. Commit saves exactly what's on the page.

## Conventions

- Money is stored as integer cents. Each amount has its currency.
- Signs are from your point of view: **negative = money out or new debt**, positive = money in or debt paid down. Credit cards, loans and mortgages have negative balances, and net worth is the sum of all balances.
- Each transaction keeps its statement text exactly as imported. Click a transaction to give it your own description (shown instead of the statement text; clear it to go back) and write notes of any length.
- An account's balance = the latest known balance (from a statement or entered by hand) + transactions since.
- Things without statements: a car or house is an asset account (type vehicle / property) whose value you update by hand ("Record a balance"). Physical gold, silver, platinum and palladium are tracked by quantity instead: add one under Accounts → Gold and other metals with what you hold now (and optionally what it cost). Tracking starts that day, at that day's market price (from [gold-api.com](https://gold-api.com), whole US dollars per troy ounce, converted at the Bank of Canada rate) × quantity × purity, and follows the price every day after; there's no earlier history. Record later purchases and sales on its page. Its page shows cost (average price paid) and gain. The bank withdrawal that paid for metal is a transfer, not spending.
- Link transfers between your own accounts (e.g. paying a credit card) so they don't count as income or spending. The Transactions page suggests pairs. In one currency, the two sides must be the same amount; when they aren't, split the bigger one (below).
- Split a transaction that is several things, from its page: a mortgage payment into principal and interest, a store receipt into groceries and household. Each part has its own amount, category, property, person and notes, and the parts must add up to the transaction. A part can be the transfer side: the principal part links to the payment on the mortgage account, and the interest part is spending (tagged to the property, for a rental). The transaction itself stays as the bank recorded it, so balances and statement checks don't change; reports count the parts instead of it. Parts can be changed or the split removed, and each change is logged with what it replaced.
- Currency conversion uses the Bank of Canada's daily USD/CAD rates, downloaded automatically when the app or the MCP server starts and every few hours after. Each conversion uses the rate for that day, or the closest earlier business day. There is no fallback rate, so the first start needs an internet connection.

## People and shared accounts

Every account and every transaction is tagged with whose it is: one person in the household, or joint. A new install starts with nobody: add your household under Settings → People (the Overview reminds you).

- **Account owner**: whose account it is. A bank account you share is one joint account.
- **Transaction owner**: whose spending it is, set separately on each transaction. On a joint chequing account, a transaction can still be just one person's.
- **Second cardholder on a credit card**: still one account (one statement, one balance). List each physical card on the account's page, with its last 4 digits and cardholder. Each transaction records which card was used.

When you import, Claude reads the card's last 4 digits or the cardholder name from the statement when they're printed. The app tags each row with that card and person. Rows without that information get the account's owner; on a joint account they're joint. If a card or name doesn't match, the import review says so. Add the card (or the person's name as printed, under Settings → People), then press **Re-match**.

## Subscriptions

The Subscriptions page lists recurring charges: streaming, software, phone, gym, insurance. The app looks through your transactions for charges that repeat on a schedule (weekly to yearly) at about the same amount, grouped by their statement text with numbers left out. It suggests each one, and you choose **It's a subscription** or **Not a subscription**. When you stop one, mark it **I cancelled it**. It stays listed, and the page warns you if it charges again. Totals per month and per year are shown in the currency chosen in the sidebar.

A yearly charge needs two years of history before the app can spot it. To track one sooner, open the transaction and choose **Track as a subscription**. The charges remain ordinary transactions, so categorize and budget them as usual. Claude can do the same with `list_subscriptions` and `set_subscription`.

## Rental property

Tag a property's income and expenses (rent, repairs, property tax, insurance) to the property from the Transactions page. Split each mortgage payment into principal (a transfer to the mortgage account) and interest (an expense tagged to the property), so the interest counts in the property's expenses. If a transaction is for one unit, say so in its notes, for example "Unit 2". The Rental property page totals each property's income and expenses by category for a year. Detailed rental bookkeeping is meant to happen outside this app.

Track the property's value and its mortgage as accounts (types "property" and "mortgage") so they count in net worth.

## Database updates and backups

When a new version of the app changes the database structure, the update is applied the next time the app starts.

- **Backup before an update:** before applying any update, the app copies your whole database to `data/backups/finance-<time>-before-<update>.db`. These are never deleted automatically.
- **Daily backup:** the first time the app or Claude's `finance` connection opens the database each day, it copies it to `data/backups/daily/finance-<date>.db`. The newest 30 daily copies are kept, plus the first copy of every month, kept for good. They protect against a mistake you notice later or a deleted file. A backup that fails never stops the app; it's tried again later. To keep a copy off this computer too, include `data/backups/` in Time Machine or another backup.
- **Restore:** stop the app, then copy the backup over `data/finance.db`. Delete `finance.db-wal` and `finance.db-shm` if they're there. Run the matching older version of the app (the backup's name says which update it predates).
- **Preview an update:** `npm run db:check` runs pending updates on a temporary copy of `data/` and lists row counts and money totals per account before and after. Your database isn't changed, and the copy is deleted afterwards.
- **Safety checks:** each update runs all-or-nothing. Afterwards the app checks that no row points at a missing one, and won't start if any does.
- **Out-of-date copies stop:** the web app and Claude's `finance` connection run separately. If one restarts with a newer version and updates the database, the other refuses to read or write until it's restarted too (stop and start the app; reconnect the `finance` server in Claude Code), so old code never writes to a newer structure.

## Keeping the numbers true

Three safeguards make sure figures don't drift and history can't be rewritten quietly.

- **Data checks** (the Data checks page, run daily; Claude's `check_data_health` runs it on demand):
  - **Statements still add up:** every imported statement's opening balance plus the transactions now in the app for its dates must equal its closing balance. That closing balance must still be the one recorded for its last day. Your bank's statements are the ground truth.
  - **Past months haven't moved:** each account's balance and your net worth at every month-end are recorded the first time a month is checked. If a figure later changes while the data behind it didn't, the calculation changed. That is reported until you accept the new figures, which you should do only for an intended fix.
  - **The data is consistent:** transfers have both sides, split transactions' parts add up to them, amounts are whole cents in the account's currency, and no row points at a missing one.
  - Any problem shows as a warning on the Overview.
- **History protection, in the database itself:**
  - A transaction's account, date, amount, currency, statement text and card can't be changed, by the app or anything else. Category, description, notes, person and property stay editable.
  - Transactions and balances are never deleted. There's no undo: a mistake is fixed with a new change (recategorize, unlink a transfer, set a hand-entered balance again, an offsetting entry), and both stay on record.
  - A balance from a statement never changes. A balance you entered by hand can be set again.
  - A committed import's statement figures never change, and the import can't be deleted.
  - A day's exchange rate, a kept file's contents and name, and a metal purchase's date, quantity and amount never change.
  - An account's type, currency and metal never change (open a new account instead). Every row's id and creation time never change.
  - The change history can't be edited or deleted.
- **Database updates check themselves:** each update fingerprints your data before and after. If it changed existing data without declaring it, the app restores the backup and refuses to start. A bug in an update can't silently rewrite your history.

## Claude access (MCP)

`src/mcp/server.mts` is an MCP server over the same code the UI uses. It's registered for Claude Code in `.mcp.json`, so Claude Code opened in this folder has it automatically (approve it on first use).

- **Read:** `get_schema`, `query_sql` (read-only connection, with a `to_ccy()` SQL function for currency conversion), plus ready-made reports: `net_worth`, `cashflow`, `spending_by_category`, `group_totals`, `budget_status`, `list_subscriptions`.
- **Write:** `import_context` / `suggest_import_rows` (Claude's suggestions on a staged import), `create_rule` / `delete_rule`, `bulk_categorize` (dry run by default, can save a rule), `update_transactions`, `split_transaction`, `create_group` / `add_to_group`, `link_transfer`, `set_balance`, `create_account`, `add_metal_holding` / `record_metal_trade`, `set_subscription`, `stage_statement` / `commit_import`, and more.
- Every write is recorded in the change history (Settings & history, or `recent_changes`) with who made it and what it replaced. Nothing is undone: Claude fixes a mistake with a new change and says what it changed. Bulk changes run as a dry run first.

To add it to Claude Desktop, put this in `~/Library/Application Support/Claude/claude_desktop_config.json` (use your own path):

```json
{
  "mcpServers": {
    "finance": {
      "command": "npx",
      "args": ["tsx", "--tsconfig", "/ABSOLUTE/PATH/personal-finance-app/tsconfig.json",
               "/ABSOLUTE/PATH/personal-finance-app/src/mcp/server.mts"]
    }
  }
}
```

## Project layout

```
src/db/            schema (Drizzle), connection, migrations runner, views, history protection, default categories
src/lib/import/    file reading, validation, review suggestions, staging/commit
src/lib/services/  accounts, transactions, people, rules, metals, subscriptions, categories/groups/properties/budgets, reports
src/lib/fx.ts      USD/CAD rates and the to_ccy() SQL function
src/lib/metals.ts  metal prices and valuation
src/lib/files.ts   kept statements and files (data/statements/)
src/lib/audit.ts   change history (append-only)
src/mcp/           MCP server for Claude (tools, schema docs for query_sql)
src/app/           Next.js pages, server actions, the USD/CAD display setting
scripts/           demo seed, migration check
drizzle/           SQL migrations (applied automatically on start)
tests/             tests against temporary databases
```

## Development

```bash
npm test             # pipeline and MCP tests against a temp database
npm run typecheck
npm run lint
npm run db:generate  # after editing src/db/schema.ts, then commit the new migration
```

Changes reach `main` only through pull requests: GitHub refuses direct pushes to it.

The repository is public, so personal details never go in it. `npm install` turns on git hooks that block any commit, and any push, containing a word from `.private-words`: a git-ignored list (one word per line) of your own names, street, employer and so on. The push check looks at every commit being sent, so it also catches a commit made with `--no-verify`. Context about you for Claude Code goes in `CLAUDE.local.md`, also git-ignored. Examples and tests use a fictional household, Alex and Sam.

Back up by copying the `data/` folder.
