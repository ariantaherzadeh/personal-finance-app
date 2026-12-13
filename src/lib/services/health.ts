import { getSqlite } from "@/db/client";
import { missingProtections } from "@/db/protect";
import type { Currency } from "@/db/schema";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { BALANCE_SQL, today } from "./accounts";
import { netWorth } from "./reports";

/**
 * The data check: is the app still telling the truth? Run once a day (and on demand), with the
 * result shown on the Overview and the Data checks page.
 *
 * - statements: your bank statements are the ground truth. Every statement balance must still be
 *   reached from the balance before it plus the transactions in between, and every imported
 *   statement's closing balance must still be the balance recorded on its last day.
 * - history: figures for closed months (each account's balance, net worth in USD) are recorded the
 *   first time they're checked, with a summary of the raw data behind them. If a figure later
 *   changes while that data hasn't, the way it's calculated changed: a regression, unless intended
 *   (then accept the new figures).
 * - integrity: transfers have both sides, amounts are whole cents in the account's currency, no row
 *   points at a missing one, and the history protections (src/db/protect.ts) are in place.
 */

export type HealthIssue = {
  check: "statements" | "history" | "integrity";
  title: string;
  detail: string;
  account_id?: number;
  date?: string;
};

export type HealthRun = {
  id: number;
  ran_at: string;
  issues: HealthIssue[];
  summary: { statements: number; checkpoints: number; months: number; accounts: number };
};

const money = (minor: number) => (minor / 100).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type Account = { id: number; name: string; currency: Currency; type: string; price_symbol: string | null; price_unit: string | null; purity: number | null; created_at: string };

function accountsList(): Account[] {
  return getSqlite().prepare(`SELECT id, name, currency, type, price_symbol, price_unit, purity, created_at FROM accounts ORDER BY id`).all() as Account[];
}

// ---------- Statements ----------

function checkStatements(): { issues: HealthIssue[]; checked: number } {
  const sqlite = getSqlite();
  const issues: HealthIssue[] = [];
  const imports = sqlite
    .prepare(
      `SELECT i.id, i.account_id, i.file_name, i.statement_start, i.statement_end, i.opening_balance_minor, i.closing_balance_minor,
              a.name, a.currency,
              (SELECT COALESCE(sum(t.amount_minor), 0) FROM transactions t
                WHERE t.account_id = i.account_id AND t.date >= i.statement_start AND t.date <= i.statement_end) AS period_sum,
              (SELECT s.balance_minor FROM balance_snapshots s WHERE s.account_id = i.account_id AND s.date = i.statement_end) AS recorded
       FROM imports i JOIN accounts a ON a.id = i.account_id
       WHERE i.status = 'committed' AND i.statement_end IS NOT NULL AND i.closing_balance_minor IS NOT NULL
       ORDER BY i.account_id, i.statement_end`,
    )
    .all() as {
    id: number;
    account_id: number;
    file_name: string;
    statement_start: string | null;
    statement_end: string;
    opening_balance_minor: number | null;
    closing_balance_minor: number;
    name: string;
    currency: string;
    period_sum: number;
    recorded: number | null;
  }[];
  for (const i of imports) {
    const where = { check: "statements" as const, account_id: i.account_id, date: i.statement_end };
    // Its transactions still take the statement from its opening to its closing balance.
    if (i.statement_start && i.opening_balance_minor != null) {
      const reached = i.opening_balance_minor + i.period_sum;
      if (reached !== i.closing_balance_minor) {
        issues.push({
          ...where,
          title: `${i.name}: the ${i.statement_start} to ${i.statement_end} statement no longer adds up`,
          detail:
            `The statement (${i.file_name}, import #${i.id}) goes from ${money(i.opening_balance_minor)} to ${money(i.closing_balance_minor)} ${i.currency}. ` +
            `The transactions now in the app for those dates give ${money(reached)}, off by ${money(reached - i.closing_balance_minor)}: ` +
            `a transaction in that period is missing, duplicated or was added.`,
        });
      }
    }
    // Its closing balance is still the balance recorded for its last day.
    if (i.recorded !== i.closing_balance_minor) {
      issues.push({
        ...where,
        title: `${i.name}: the balance on ${i.statement_end} differs from its statement`,
        detail:
          `The statement (import #${i.id}) closes at ${money(i.closing_balance_minor)} ${i.currency}, but the balance recorded for that day is ` +
          (i.recorded == null ? "missing." : `${money(i.recorded)}: it was set again after the import.`),
      });
    }
  }
  return { issues, checked: imports.length };
}

// ---------- History ----------

/** Month-ends from the first data up to the end of last month. */
function closedMonthEnds(): string[] {
  const first = (getSqlite()
    .prepare(`SELECT min(d) AS d FROM (SELECT min(date) AS d FROM transactions UNION ALL SELECT min(date) FROM balance_snapshots UNION ALL SELECT min(date) FROM asset_holdings)`)
    .get() as { d: string | null }).d;
  if (!first) return [];
  const out: string[] = [];
  const now = today();
  for (let y = Number(first.slice(0, 4)), m = Number(first.slice(5, 7)); ; m++) {
    if (m > 12) [y, m] = [y + 1, 1];
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    if (end >= now.slice(0, 8) + "01") break; // the current month isn't closed yet
    out.push(end);
  }
  return out;
}

/** A summary of the raw data a balance on `date` depends on, independent of how it's calculated. */
function accountInputs(a: Account, date: string): string {
  const sqlite = getSqlite();
  if (a.price_symbol) {
    const h = sqlite.prepare(`SELECT count(*) AS n, total(quantity) AS q FROM asset_holdings WHERE account_id = ? AND date <= ?`).get(a.id, date) as { n: number; q: number };
    const p = sqlite.prepare(`SELECT date, price_usd FROM market_prices WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT 1`).get(a.price_symbol, date) as
      | { date: string; price_usd: number }
      | undefined;
    return `metal:${a.price_symbol}:${a.price_unit}:${a.purity}:${a.currency}:${a.created_at}|hold:${h.n}:${h.q}|price:${p?.date}:${p?.price_usd}`;
  }
  const t = sqlite.prepare(`SELECT count(*) AS n, COALESCE(sum(amount_minor), 0) AS s FROM transactions WHERE account_id = ? AND date <= ?`).get(a.id, date) as { n: number; s: number };
  const s = sqlite.prepare(`SELECT count(*) AS n, COALESCE(sum(balance_minor), 0) AS s, max(date) AS d FROM balance_snapshots WHERE account_id = ? AND date <= ?`).get(a.id, date) as {
    n: number;
    s: number;
    d: string | null;
  };
  const last = s.d ? (sqlite.prepare(`SELECT balance_minor FROM balance_snapshots WHERE account_id = ? AND date = ?`).get(a.id, s.d) as { balance_minor: number }).balance_minor : null;
  return `${a.currency}:${a.type}|tx:${t.n}:${t.s}|snap:${s.n}:${s.s}:${s.d}:${last}`;
}

type Checkpoint = { subject: string; as_of: string; value_minor: number; inputs: string };

function checkHistory(accounts: Account[]): { issues: HealthIssue[]; checked: number; months: number } {
  const sqlite = getSqlite();
  const months = closedMonthEnds();
  const existing = new Map(
    (sqlite.prepare(`SELECT subject, as_of, value_minor, inputs FROM history_checkpoints`).all() as Checkpoint[]).map((c) => [`${c.subject}|${c.as_of}`, c]),
  );
  const balance = sqlite.prepare(`SELECT (${BALANCE_SQL}) AS b FROM accounts a WHERE a.id = :id`);
  const upsert = sqlite.prepare(
    `INSERT INTO history_checkpoints (subject, as_of, value_minor, inputs) VALUES (?, ?, ?, ?)
     ON CONFLICT (subject, as_of) DO UPDATE SET value_minor = excluded.value_minor, inputs = excluded.inputs, recorded_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  );
  const issues: HealthIssue[] = [];
  let checked = 0;
  const compare = (subject: string, label: string, asOf: string, value: number, inputs: string, currency: string, accountId?: number) => {
    checked++;
    const prev = existing.get(`${subject}|${asOf}`);
    if (prev && prev.inputs === inputs && prev.value_minor !== value) {
      // Same data, different answer: keep the recorded figure until the change is accepted.
      issues.push({
        check: "history",
        account_id: accountId,
        date: asOf,
        title: `${label} at the end of ${asOf.slice(0, 7)} changed with no change to its data`,
        detail:
          `It was ${money(prev.value_minor)} ${currency}; it's now ${money(value)} (${value > prev.value_minor ? "+" : ""}${money(value - prev.value_minor)}). ` +
          `Nothing it's calculated from was changed, so the calculation itself changed. If that was intended, accept the new figures.`,
      });
      return;
    }
    if (!prev || prev.inputs !== inputs || prev.value_minor !== value) upsert.run(subject, asOf, value, inputs);
  };
  atomic(() => {
    for (const date of months) {
      const all: string[] = [];
      for (const a of accounts) {
        const inputs = accountInputs(a, date);
        all.push(`${a.id}=${inputs}`);
        compare(`account:${a.id}`, a.name, date, (balance.get({ id: a.id, date }) as { b: number }).b, inputs, a.currency, a.id);
      }
      const rate = sqlite.prepare(`SELECT date, rate FROM fx_rates WHERE base = 'USD' AND quote = 'CAD' AND date <= ? ORDER BY date DESC LIMIT 1`).get(date) as
        | { date: string; rate: number }
        | undefined;
      if (!rate) continue; // no rate yet: net worth can't be known
      let nw: number;
      try {
        nw = netWorth({ currency: "USD", date }).net_worth_minor;
      } catch {
        continue;
      }
      compare("net_worth:USD", "Net worth (USD)", date, nw, `${all.join(";")}|fx:${rate.date}:${rate.rate}`, "USD");
    }
  });
  return { issues, checked, months: months.length };
}

// ---------- Integrity ----------

function checkIntegrity(): HealthIssue[] {
  const sqlite = getSqlite();
  const issues: HealthIssue[] = [];
  const add = (title: string, detail: string) => issues.push({ check: "integrity", title, detail });
  const transfers = sqlite
    .prepare(
      // A side is a whole transaction or a part of a split one.
      `SELECT transfer_id, count(*) AS n
       FROM (SELECT transfer_id FROM transactions WHERE transfer_id IS NOT NULL
             UNION ALL SELECT transfer_id FROM transaction_parts WHERE transfer_id IS NOT NULL)
       GROUP BY transfer_id HAVING count(*) != 2`,
    )
    .all() as { transfer_id: string; n: number }[];
  if (transfers.length) add(`${transfers.length} transfer(s) without exactly two sides`, `Transfer ids: ${transfers.slice(0, 10).map((t) => `${t.transfer_id} (${t.n})`).join(", ")}`);
  const badSplits = sqlite
    .prepare(
      `SELECT t.id, t.amount_minor, sum(p.amount_minor) AS parts, count(*) AS n, t.transfer_id
       FROM transaction_parts p JOIN transactions t ON t.id = p.transaction_id
       GROUP BY t.id HAVING sum(p.amount_minor) != t.amount_minor OR count(*) < 2 OR t.transfer_id IS NOT NULL`,
    )
    .all() as { id: number; amount_minor: number; parts: number; n: number; transfer_id: string | null }[];
  if (badSplits.length) {
    add(
      `${badSplits.length} split transaction(s) whose parts don't match`,
      "A split's parts must add up to the transaction, number at least two, and the transaction itself can't also be linked as a transfer. " +
        badSplits
          .slice(0, 10)
          .map((s) => `#${s.id}: ${s.amount_minor / 100} vs parts ${s.parts / 100} (${s.n})${s.transfer_id ? ", linked as a whole" : ""}`)
          .join("; "),
    );
  }
  const wrongCcy = sqlite
    .prepare(`SELECT count(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.currency != a.currency`)
    .get() as { n: number };
  if (wrongCcy.n) add(`${wrongCcy.n} transaction(s) in a different currency than their account`, "Each transaction should be in its account's currency.");
  const notCents = sqlite
    .prepare(
      `SELECT (SELECT count(*) FROM transactions WHERE typeof(amount_minor) != 'integer')
            + (SELECT count(*) FROM balance_snapshots WHERE typeof(balance_minor) != 'integer') AS n`,
    )
    .get() as { n: number };
  if (notCents.n) add(`${notCents.n} amount(s) not stored as whole cents`, "Money must be stored as integer cents.");
  const broken = sqlite.pragma("foreign_key_check") as unknown[];
  if (broken.length) add(`${broken.length} row(s) point at missing rows`, JSON.stringify(broken.slice(0, 5)));
  const missing = missingProtections(sqlite);
  if (missing.length) add("History protection is missing", `Missing: ${missing.join(", ")}. Restart the app to put it back.`);
  return issues;
}

// ---------- Running it ----------

/** Runs every check now and records the result. */
export function runHealthCheck(): HealthRun {
  const accounts = accountsList();
  const statements = checkStatements();
  const history = checkHistory(accounts);
  const issues = [...statements.issues, ...history.issues, ...checkIntegrity()];
  const summary = { statements: statements.checked, checkpoints: history.checked, months: history.months, accounts: accounts.length };
  const r = getSqlite()
    .prepare(`INSERT INTO health_runs (issues, summary) VALUES (?, ?) RETURNING id, ran_at`)
    .get(JSON.stringify(issues), JSON.stringify(summary)) as { id: number; ran_at: string };
  // Keep a year of daily results.
  getSqlite().prepare(`DELETE FROM health_runs WHERE id NOT IN (SELECT id FROM health_runs ORDER BY id DESC LIMIT 400)`).run();
  return { ...r, issues, summary };
}

export function latestHealth(): HealthRun | null {
  const r = getSqlite().prepare(`SELECT * FROM health_runs ORDER BY id DESC LIMIT 1`).get() as
    | { id: number; ran_at: string; issues: string; summary: string }
    | undefined;
  return r ? { ...r, issues: JSON.parse(r.issues), summary: JSON.parse(r.summary) } : null;
}

/** The latest result, running the check first if it hasn't run today. */
export function dailyHealth(): HealthRun {
  const last = latestHealth();
  const day = (iso: string) => new Date(iso).toLocaleDateString("en-CA");
  if (last && day(last.ran_at) === today()) return last;
  return runHealthCheck();
}

/**
 * Accepts the current figures for closed months whose calculation changed: records them as the new
 * reference. For an intended change in how something is calculated. Logged in the change history.
 */
export function acceptHistoryChanges(actor: Actor) {
  const run = runHealthCheck();
  const drifted = run.issues.filter((i) => i.check === "history");
  if (!drifted.length) return { accepted: 0 };
  atomic(() => {
    getSqlite().prepare(`DELETE FROM history_checkpoints WHERE (subject, as_of) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?))`).run(
      JSON.stringify(drifted.map((i) => [i.account_id != null ? `account:${i.account_id}` : "net_worth:USD", i.date])),
    );
    recordAudit({ actor, action: "accept_history_changes", summary: `Accepted ${drifted.length} changed figure(s) for past months`, details: { issues: drifted } });
  });
  return { accepted: drifted.length, run: runHealthCheck() };
}
