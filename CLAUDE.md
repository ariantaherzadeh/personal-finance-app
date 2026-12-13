@AGENTS.md

# Personal finance app

Local-only Next.js 16 + SQLite (better-sqlite3, Drizzle) app. See README.md for what it does and how each feature works.

## Who it's for and why it's built this way

- Cross-border households with money in the US and Canada: day-to-day banking in one country, with accounts, cards, a
  mortgage or a rental property in the other. So: USD and CAD accounts, totals shown in USD by default, with one switch
  to CAD. There are no separate Canada / US views.
- A household is whoever the user adds under People (none to start), plus joint. Every account and transaction says
  whose it is.
- Each user runs it on their own computer (`127.0.0.1`, no login, no hosting, no cloud sync). `data/` never leaves the machine.
- **Claude Code is the AI. Never add an Anthropic API key or SDK call.** It runs on each user's own Claude subscription.
- **Claude Code reads the statements, not code.** Banks' CSV, Excel and PDF formats differ and change, so there are no
  per-bank parsers: Claude parses a file and hands rows to `stage_statement`; the app then checks the parse
  deterministically (`src/lib/import/validate.ts`) and the user reviews it before commit. Improve the checks and the
  review flow rather than writing parsers. `src/lib/import/extract.ts` only turns a file into text rows for Claude.
- Claude Code also reads and writes the data through the `finance` MCP server (questions, categorizing, rules, imports),
  which is why features live in `src/lib/` where both the UI and the MCP server can use them.

## This repository is public

- Never commit real personal or financial details: names, addresses, account or card numbers, balances, statements,
  employers, or anything about the people who use it. Examples, tests, comments and demo data use the fictional
  household "Alex" and "Sam" with made-up card numbers and places.
- Details about the person you're working with, when there are any, are in `CLAUDE.local.md` (git-ignored). Use them
  to understand what they need; never copy them into a tracked file or a commit message.
- Git hooks (`.githooks/`, running `scripts/check-private.mts`) block a commit, a commit message or a push that
  contains any word listed in `.private-words` (git-ignored, one word per line). Don't bypass them with `--no-verify`.

## Decisions already made (don't reverse without asking)

- Totals are converted into one currency chosen in the sidebar (USD default, CAD option), remembered in a cookie.
  `accounts.country` only labels where an account is held; it isn't a filter.
- Conversion uses Bank of Canada daily USD/CAD rates, by each transaction's date. No fallback rate: no rate, no total.
- One budget per category, set in either currency, shown converted.
- Physical metals: tracked from the day they're added, at that day's price (whole US dollars per troy ounce from
  gold-api.com, updated daily). No back-filled history and no hand-entered prices.
- Rental property: income and expenses are tagged to it for a yearly P&L; detailed rental bookkeeping stays outside.
- Every file the user hands Claude is kept under `data/statements/` (once per content hash) and listed on the Files page.

## Rules

- All business logic lives in `src/lib/` and is shared by the UI (`src/app/actions.ts`) and the MCP server (`src/mcp/server.mts`). Never put logic in only one of them.
- Every write goes through a service function that runs inside `atomic()` and calls `recordAudit`, with details that include what it replaced where that matters. New write paths must do the same. There is no undo, by the user's decision: financial history is never rewritten, and a mistake is fixed with a new, forward change. Unlinking a transfer is such a change. Don't add undo or reversal of past changes. Exceptions: staged import rows are a draft and edits to them aren't logged (committing them is); the data check's own records (`history_checkpoints`, `health_runs`) are derived and aren't logged.
- History is protected by SQLite triggers (`src/db/protect.ts`): facts as recorded never change, interpretations stay editable. A transaction's account, date, amount, currency, statement text, card and import never change; transactions and balance snapshots are never deleted; a statement's balance, a committed import, a day's exchange rate, a kept file's identity, a metal trade's figures, an account's type/currency/metal and every row's id and created_at never change; the audit log is append-only. A new column holding a fact belongs in these locks. Don't work around them. A feature that seems to need it (editing an amount, deleting a transaction) is a design question for the user first.
- Reports count `transaction_lines` (`src/db/views.ts`), not `transactions`: a split transaction counts as its parts (`transaction_parts`). Balances and statement checks use `transactions`, where the whole amount is what counts. A new report reads the view.
- Money: integer cents (`*_minor`), owner's sign convention (negative = out / debt). Convert with `toMinor()`; never store floats. Exceptions: `fx_rates.rate` is a REAL rate, and `market_prices.price_usd` is whole US dollars per troy ounce (INTEGER); a value computed from them is rounded to cents before it's stored or added up.
- Schema change: edit `src/db/schema.ts`, run `npm run db:generate`, commit the migration in `drizzle/`. Migrations run on startup, after an automatic backup to `data/backups/` (`src/db/migrations.ts`). There's also a daily backup to `data/backups/daily/` (`src/db/backups.ts`), and a process whose code is older than the database refuses to use it (`OutdatedAppError` in `src/db/client.ts`).
- `data/` is the user's real financial data: never read, modify, or delete it unless the user asks. Use `.demo-data/` (`npm run demo:seed`) or tests' temp dirs for experiments.
- Run `npm test`, `npm run typecheck` and `npm run lint` before calling work done. CI runs the same on every pull request, and `main` requires it to pass.
- `tests/golden/reports.json` pins every report's numbers on a fixed household. If a change moves them, find out why. Only for an intended change, run `npm run test:golden` and say in the pull request which numbers moved and why.
- The data check (`src/lib/services/health.ts`, Data checks page, `check_data_health`) re-verifies statements, past month-end figures and consistency daily. Never silence a check to make a problem go away.
- `main` is protected on GitHub: no direct or force pushes. Work on a branch, push it, and open a pull request to merge.
- Check UI changes in the demo app (`npm run demo:seed`, then the `finance-demo` launch config, port 3100), not on real
  data. The real app is the `finance` config on port 3000.
- Migrations and the cached DB handle load at process start: restart the app after a migration. If the app or the MCP server reports the database was updated by a newer version, restart it (reconnect `finance` for the MCP server). After changing MCP
  tools, the user has to reconnect the `finance` server in Claude Code to see them.

## Changing the database structure safely

- **Consult first** when a change touches existing data: moving rows between tables or accounts, merging, splitting, reassigning, deleting, dropping a column or table that holds data, or changing what a value means. Before writing the migration, show the user a short plan: what changes, what happens to each kind of affected row (where it goes, what is kept, what is lost), and what can't be undone. Wait for their OK. Purely additive changes (a new table, a new nullable column, a new index) don't need this.
- A migration may not change existing data in protected tables (`PROTECTED` in `src/db/migrations.ts`) unless it says so on its own line: `-- finance:changes-data <why>` (only after the user's OK, per the point above). Otherwise the app restores the backup and refuses to start. A migration that changes a protected transaction column must also run under that declaration, since the triggers allow it only then.
- Read the SQL `db:generate` writes. If it rebuilds a table (`__new_<table>`), make sure nothing is dropped by accident; migrations run with foreign keys off and are followed by a `foreign_key_check`, so the app refuses to start on broken links.
- Hand-written data steps (copying values before a column is dropped) go in the generated migration file, above the statements that drop anything.
- Test every migration on a copy of a database built with the previous migrations (e.g. an old `.demo-data`), comparing counts and totals before and after: `npm run db:check -- <data dir>` does this on a copy.
- Before the user starts the app on real data with a pending migration that touches existing data, offer to run `npm run db:check` (it reads `data/`, so only with their OK) and walk them through the report.

## Answering questions about the user's finances

Use the `finance` MCP server (registered in `.mcp.json`): `get_schema` then `query_sql`. Don't open the SQLite file directly. Bulk writes: dry run first, show the user, then apply.
